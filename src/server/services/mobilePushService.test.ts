import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MobilePushService, inQuietHours, migrateMobilePushStore, pushEvent, validatePushInput, type MobileActivity, type PushInput } from './mobilePushService.js'
import { DesktopPullTransport, ExpoPushTransport, MobilePushRouter, PushDeliveryRejectedError, type PushDelivery } from './mobilePushTransport.js'
import type { ScheduledRunNotice } from '../../shared/taskSchedule.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
const input = (extra: Partial<PushInput> = {}): PushInput => ({ platform: 'ios', token: 'a'.repeat(64), hostId: 'local-phone-host-a', preferences: { decisions: true, completed: true, errors: true }, quietHours: { enabled: false, start: '22:00', end: '08:00' }, timeZone: 'Asia/Shanghai', ...extra })
const completed = (at = Date.parse('2026-10-24T04:00:00Z')): MobileActivity => ({ id: 's', activityState: 'idle', terminalOutcome: 'completed', completedAt: at })
function fixture(configured = true, beforeRead?: () => void) {
  const directory = mkdtempSync(path.join(tmpdir(), 'mobile-push-'))
  let activities: MobileActivity[] = [], now = Date.parse('2026-10-24T04:00:00Z'), remoteActive = true
  const sent: PushDelivery[] = []
  const transport = { configured: () => configured, send: async (delivery: PushDelivery): Promise<'sent' | 'invalidToken'> => { sent.push(delivery); return 'sent' } }
  const service = new MobilePushService({ directory, transport, activities: async () => {
    beforeRead?.()
    return activities
  }, summary: async () => ({ title: 'fixture session' }), now: () => now })
  service.start(() => remoteActive)
  cleanups.push(() => { service.stop(); rmSync(directory, { recursive: true, force: true }) })
  return { service, directory, sent, transport, now: () => now, state: (value: MobileActivity[]) => { activities = value }, advance: (ms: number) => { now += ms }, revoke: () => { remoteActive = false } }
}

test('configuration absence is normal unavailability and never records successful registration', () => {
  const f = fixture(false)
  expect(f.service.status()).toEqual({ status: 'notConfigured', platforms: { ios: false, android: false }, providers: { expo: false, desktop: false } })
  expect(f.service.register(input(), {})).toEqual({ registered: false, status: 'notConfigured' })
})

const expoToken = 'ExponentPushToken[fixture-device-a]'
const pullToken = 'p'.repeat(43)

test('address retries stop on expiry, revocation or three failed attempts', async () => {
  const host = fixture()
  const owner = { remoteDeviceId: 'phone' }
  const send = host.transport.send
  host.transport.send = async delivery => {
    await send(delivery)
    throw new Error('offline')
  }
  const notify = (url: string) => host.service.notifyHostAddress(url, () => 'b'.repeat(64))
  host.service.register(input(), owner)
  await notify('https://sleep.test')
  host.advance(300_000)
  await notify('https://sleep.test')
  expect(host.sent).toHaveLength(1)
  for (let attempt = 0; attempt < 4; attempt++) await notify('https://offline.test')
  expect(host.sent).toHaveLength(4)
  await notify('https://revoked.test')
  host.revoke()
  await notify('https://revoked.test')
  expect(host.sent).toHaveLength(5)
})

test('address changes retry only failed remote notifications and discard superseded retries', async () => {
  const host = fixture()
  const owner = { remoteDeviceId: 'phone' }
  const resolve = (id: string) => id === 'phone' ? 'a'.repeat(64) : undefined
  host.service.register(input(), {})
  host.service.register(input(), { remoteDeviceId: 'other' })
  host.service.register(input({ kind: 'liveActivity', sessionId: 'session', activityId: 'activity' }), owner)
  host.service.register(input(), owner)
  host.service.register(input({ platform: 'android', provider: 'expo', token: expoToken }), owner)
  const send = host.transport.send
  host.transport.send = async delivery => {
    await send(delivery)
    if (delivery.provider === 'expo') throw new Error('offline')
    return 'sent'
  }
  const notify = (url = 'https://first.test') => host.service.notifyHostAddress(url, resolve)
  await notify()
  await notify()
  expect(host.sent.map(item => item.provider)).toEqual([undefined, 'expo', 'expo'])
  expect(host.sent[0]?.payload.eventType).toBe('host_address')
  host.transport.send = send
  await notify('https://second.test')
  await notify('https://second.test')
  expect(host.sent).toHaveLength(5)
  host.revoke()
  await notify('https://third.test')
  expect(host.sent).toHaveLength(5)
})

function relayFixture(now?: () => number) {
  const directory = mkdtempSync(path.join(tmpdir(), 'mobile-push-relay-'))
  let activities: MobileActivity[] = [], remoteActive = true
  const sent: PushDelivery[] = []
  const desktop = new DesktopPullTransport(now)
  // Only the publisher's own computer has APNs / FCM keys; relays need none.
  const transport = new MobilePushRouter({ configured: () => false, send: async () => { throw new Error('direct push is not configured') } }, { configured: () => true, send: async delivery => { sent.push(delivery); return 'sent' } }, desktop)
  const service = new MobilePushService({ directory, now, transport, pull: (token, ack, signal) => desktop.pull(token, ack, signal, 0), activities: async () => activities, summary: async () => ({ title: 'fixture session' }) })
  service.start(() => remoteActive)
  cleanups.push(() => { service.stop(); rmSync(directory, { recursive: true, force: true }) })
  return { service, directory, sent, state: (value: MobileActivity[]) => { activities = value }, revoke: () => { remoteActive = false } }
}

test('relay providers validate their own token shapes and never carry ActivityKit tokens', () => {
  expect(validatePushInput(input({ provider: 'expo', token: expoToken }))).toBe(true)
  expect(validatePushInput(input({ provider: 'expo', token: 'ExpoPushToken[x]', platform: 'android' }))).toBe(true)
  expect(validatePushInput(input({ provider: 'desktop', platform: 'android', token: pullToken }))).toBe(true)
  for (const value of [
    input({ provider: 'expo' }),
    input({ provider: 'expo', token: 'ExponentPushToken[has space]' }),
    input({ token: expoToken }),
    input({ provider: 'desktop', token: pullToken }),
    input({ provider: 'desktop', platform: 'android', token: 'short' }),
    input({ provider: 'desktop', platform: 'android', token: `${'p'.repeat(43)}/` }),
    { ...input({ token: expoToken }), provider: 'fcm' },
    input({ provider: 'expo', token: expoToken, kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'a', name: 'AgentMatesTaskActivity' }),
  ]) expect(validatePushInput(value)).toBe(false)
})

test('a computer without APNs / FCM keys still delivers through Expo and the phone pull', async () => {
  const f = relayFixture()
  expect(f.service.status()).toEqual({ status: 'configured', platforms: { ios: false, android: false }, providers: { expo: true, desktop: true } })
  expect(f.service.register(input(), {})).toEqual({ registered: false, status: 'notConfigured' })
  expect(f.service.register(input({ provider: 'expo', token: expoToken, delivery: { timeSensitive: true } }), {}).registered).toBe(true)
  expect(f.service.register(input({ provider: 'desktop', platform: 'android', token: pullToken, delivery: { channels: 'split' } }), {}).registered).toBe(true)
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash', preview: 'rm -rf build' }]); await f.service.tick()
  expect(f.sent).toEqual([{ platform: 'ios', kind: 'notification', provider: 'expo', token: expoToken, payload: { title: 'fixture session', body: 'rm -rf build', data: { hostId: 'local-phone-host-a', sessionId: 's', requestId: 'q1', eventType: 'decision' }, categoryId: 'agentmatesTool', sound: 'default', priority: 'high', ttl: 300, interruptionLevel: 'time-sensitive' } }])
  const pulled = await f.service.pull(pullToken, undefined, {}, new AbortController().signal)
  const pulledId = pulled?.[0]?.id
  expect(typeof pulledId).toBe('string')
  expect(pulled).toEqual([{ id: pulledId!, title: 'fixture session', body: 'rm -rf build', data: { hostId: 'local-phone-host-a', sessionId: 's', requestId: 'q1', eventType: 'decision' }, category: 'agentmatesTool', channelId: 'agentmates-decisions' }])
  // An acknowledged alert is never handed out twice.
  expect(await f.service.pull(pullToken, pulledId, {}, new AbortController().signal)).toEqual([])
  f.state([completed()]); await f.service.tick()
  expect(f.sent[1]?.payload).toMatchObject({ body: '任务已完成', categoryId: 'agentmatesResult' })
  expect(f.sent[1]?.payload.interruptionLevel).toBeUndefined()
  expect(await f.service.pull(pullToken, undefined, {}, new AbortController().signal)).toMatchObject([{ body: '任务已完成', channelId: 'agentmates-completed' }])
})

test('only the registered owner of a pull token may read its alerts', async () => {
  const f = relayFixture()
  const signal = new AbortController().signal
  f.service.register(input({ provider: 'desktop', platform: 'android', token: pullToken }), { remoteDeviceId: 'phone-a' })
  f.service.register(input({ provider: 'expo', token: expoToken }), {})
  expect(await f.service.pull(pullToken, undefined, { remoteDeviceId: 'phone-a' }, signal)).toEqual([])
  expect(await f.service.pull(pullToken, undefined, { remoteDeviceId: 'phone-b' }, signal)).toBeUndefined()
  expect(await f.service.pull(pullToken, undefined, {}, signal)).toBeUndefined()
  expect(await f.service.pull('q'.repeat(43), undefined, { remoteDeviceId: 'phone-a' }, signal)).toBeUndefined()
  // An Expo registration is not a pull registration.
  expect(await f.service.pull(expoToken, undefined, {}, signal)).toBeUndefined()
  f.revoke()
  expect(await f.service.pull(pullToken, undefined, { remoteDeviceId: 'phone-a' }, signal)).toBeUndefined()
})

test('the phone test reaches a pull registration and Expo reports removed devices', async () => {
  const f = relayFixture()
  f.service.register(input({ provider: 'desktop', platform: 'android', token: pullToken, delivery: { channels: 'split' } }), {})
  expect(await f.service.sendTest(pullToken, undefined, {})).toEqual({ status: 'sent' })
  // The test must be able to show a banner: the phone creates "completed" at default
  // importance (no heads-up), so the test rides the high-importance decisions channel.
  expect(await f.service.pull(pullToken, undefined, {}, new AbortController().signal)).toMatchObject([{ title: '测试通知 · EchoFlow AgentMates', category: 'agentmatesResult', channelId: 'agentmates-decisions', data: { hostId: 'local-phone-host-a', eventType: 'test' } }])
  f.service.register(input({ provider: 'expo', token: expoToken }), {})
  expect(await f.service.sendTest(expoToken, undefined, {})).toEqual({ status: 'sent' })
  expect(f.sent[0]?.payload).toMatchObject({ title: '测试通知 · EchoFlow AgentMates', categoryId: 'agentmatesResult', data: { eventType: 'test' } })
})

test('a remote listener restart pauses delivery but keeps the registration; only losing the pairing deletes it', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mobile-push-listener-'))
  const sent: PushDelivery[] = []
  let activities: MobileActivity[] = [], listening = true, paired = true
  const desktop = new DesktopPullTransport()
  const transport = new MobilePushRouter({ configured: () => false, send: async () => 'sent' }, { configured: () => true, send: async delivery => { sent.push(delivery); return 'sent' } }, desktop)
  const service = new MobilePushService({ directory, transport, pull: (token, ack, signal) => desktop.pull(token, ack, signal, 0), activities: async () => activities, summary: async () => null })
  service.start(() => listening, () => paired)
  cleanups.push(() => { service.stop(); rmSync(directory, { recursive: true, force: true }) })
  service.register(input({ provider: 'expo', token: expoToken }), { remoteDeviceId: 'phone' })
  service.register(input({ provider: 'desktop', platform: 'android', token: pullToken }), { remoteDeviceId: 'phone' })
  const stored = () => JSON.parse(readFileSync(path.join(directory, 'mobile-push.json'), 'utf8')).registrations.length
  activities = [{ id: 's', activityState: 'running' }]; await service.tick()
  // cloudflared exits and the desktop stops the listener while it reconnects.
  listening = false
  activities = [{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }]; await service.tick()
  expect(sent).toEqual([])
  expect(stored()).toBe(2)
  // The tunnel is back: the approval that started meanwhile still reaches the phone.
  listening = true
  await service.tick()
  expect(sent.map(item => item.payload.categoryId)).toEqual(['agentmatesTool'])
  expect(await service.pull(pullToken, undefined, { remoteDeviceId: 'phone' }, new AbortController().signal)).toHaveLength(1)
  paired = false; listening = false
  await service.tick()
  expect(stored()).toBe(0)
})

test('a stalled Expo send never holds back alerts for phones that pull', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mobile-push-lanes-'))
  const desktop = new DesktopPullTransport()
  let release!: () => void
  const stalled = new Promise<void>(resolve => { release = resolve })
  const expoSends: string[] = []
  // exp.host unreachable: each attempt hangs until its 15 s timeout.
  const expo = { configured: () => true, send: async (delivery: PushDelivery) => { expoSends.push(String((delivery.payload.data as { requestId?: string }).requestId)); await stalled; throw new Error('timeout') } }
  let activities: MobileActivity[] = [{ id: 'a', activityState: 'running' }, { id: 'b', activityState: 'running' }]
  const service = new MobilePushService({ directory, transport: new MobilePushRouter({ configured: () => false, send: async () => 'sent' }, expo, desktop), pull: (token, ack, signal) => desktop.pull(token, ack, signal, 0), activities: async () => activities, summary: async () => null })
  cleanups.push(() => { release(); void service.stop(); rmSync(directory, { recursive: true, force: true }) })
  service.register(input({ provider: 'expo', token: expoToken }), {})
  service.register(input({ provider: 'desktop', platform: 'android', token: pullToken }), {})
  await service.tick()
  activities = [{ id: 'a', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }, { id: 'b', activityState: 'running' }]
  const first = service.tick()
  for (let i = 0; i < 20 && !expoSends.length; i++) await Bun.sleep(1)
  expect(expoSends).toEqual(['q1'])
  // A second approval arrives while the Expo send is still hanging; the next interval tick runs.
  activities = [{ id: 'a', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }, { id: 'b', activityState: 'waiting', requestId: 'q2', toolName: 'Bash' }]
  await service.tick()
  const pulled = await desktop.pull(pullToken, undefined, new AbortController().signal, 0)
  expect(pulled.map(item => (item.data as { requestId: string }).requestId)).toEqual(['q1', 'q2'])
  release()
  await first
})

test('the latest Expo failure is reported to phones until a send succeeds again', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mobile-push-expo-error-'))
  let fail: Error | undefined = new Error('fetch failed')
  const expo = { configured: () => true, send: async () => { if (fail) throw fail; return 'sent' as const } }
  const service = new MobilePushService({ directory, transport: new MobilePushRouter({ configured: () => false, send: async () => 'sent' }, expo, new DesktopPullTransport()), pull: async () => [], activities: async () => [], summary: async () => null })
  cleanups.push(() => { void service.stop(); rmSync(directory, { recursive: true, force: true }) })
  service.register(input({ provider: 'expo', token: expoToken }), {})
  expect(service.status().relayErrors).toBeUndefined()
  expect(await service.sendTest(expoToken, undefined, {})).toMatchObject({ status: 'failed' })
  expect(service.status().relayErrors).toEqual({ expo: '电脑连不上 Expo 推送服务（exp.host）' })
  // An answer from Expo itself names its reason, e.g. missing APNs credentials on EAS.
  fail = new Error('Expo push rejected delivery (InvalidCredentials)')
  await service.sendTest(expoToken, undefined, {})
  expect(service.status().relayErrors).toEqual({ expo: 'Expo 推送服务拒绝了发送（InvalidCredentials）' })
  expect(JSON.stringify(service.status())).not.toContain(expoToken)
  fail = undefined
  expect(await service.sendTest(expoToken, undefined, {})).toEqual({ status: 'sent' })
  expect(service.status().relayErrors).toBeUndefined()
})

test('a phone from before relays hears "not configured" from a computer without its own keys', async () => {
  const f = relayFixture()
  expect(await f.service.sendTest('a'.repeat(64), undefined, {})).toEqual({ status: 'notConfigured' })
  const keyed = fixture()
  expect(await keyed.service.sendTest('a'.repeat(64), undefined, {})).toEqual({ status: 'noRegistration' })
})

test('stores written before relay providers load unchanged and keep using direct push', async () => {
  const f = fixture()
  // A registration persisted by the previous version: no provider field.
  f.service.register(input(), {})
  const file = path.join(f.directory, 'mobile-push.json')
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  expect(legacy.registrations[0].provider).toBeUndefined()
  const migrated = migrateMobilePushStore(legacy)
  expect(migrated.registrations).toHaveLength(1)
  expect(migrateMobilePushStore({ ...legacy, registrations: [{ ...legacy.registrations[0], provider: 'carrier-pigeon' }] }).registrations).toEqual([])
  const restarted = new MobilePushService({ directory: f.directory, now: f.now, transport: f.transport, activities: async () => [{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }], summary: async () => null })
  await restarted.tick()
  restarted.stop()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.provider).toBeUndefined()
  expect(f.sent[0]?.payload).toMatchObject({ aps: { category: 'agentmatesTool' } })
})

test('saved registrations keep metadata checks without requiring the original device tokens', () => {
  const f = fixture()
  f.service.register(input(), {})
  const saved = JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8'))
  const [row] = saved.registrations
  const activity = {
    ...row, kind: 'liveActivity', sessionId: 'chat', activityId: 'activity',
    name: 'AgentMatesTaskActivity', extension: { source: 'old-client' },
  }
  expect(activity).not.toHaveProperty('deviceToken')
  expect(validatePushInput(input({
    kind: 'liveActivity', name: activity.name, sessionId: 'chat', activityId: 'activity',
  }))).toBe(false)
  const registrations = [
    activity,
    { ...activity, sessionId: '' },
    { ...activity, provider: 'expo' },
    { ...row, platform: 'unknown' },
    { ...row, provider: 'desktop' },
    { ...row, platform: 'android', provider: 'desktop', hostId: '' },
    { ...row, quietHours: { enabled: false, start: '25:00', end: '09:00' } },
  ]
  expect(migrateMobilePushStore({ ...saved, registrations }).registrations).toEqual([activity])
})

test.each(['decisions', 'completed', 'errors'])('new and stored registrations require a boolean %s preference', key => {
  const f = fixture()
  const original = input()
  f.service.register(original, {})
  const file = path.join(f.directory, 'mobile-push.json')
  const bytes = readFileSync(file, 'utf8')
  const saved = JSON.parse(bytes)
  const preferences = { ...original.preferences, [key]: 'false' }
  expect(validatePushInput({ ...original, preferences })).toBe(false)
  const invalid = { ...saved.registrations[0], id: 'invalid', preferences }
  const mixed = { ...saved, registrations: [invalid, ...saved.registrations] }
  const originalRecords = structuredClone(mixed)
  expect(migrateMobilePushStore(mixed)).toEqual(saved)
  expect(mixed).toEqual(originalRecords)
})

test('registration rejects client ownership, malformed preferences and invalid time zones', () => {
  expect(validatePushInput(input())).toBe(true)
  for (const value of [input({ timeZone: 'not-a-zone' }), { ...input(), owner: 'remote:someone' }, { ...input(), preferences: { decisions: true } }, input({ token: '../secret' }), input({ kind: 'liveActivity', platform: 'android' }), { ...input(), quietHours: { enabled: true, start: '24:00', end: '08:00' } }]) expect(validatePushInput(value)).toBe(false)
})

test('old store migration preserves unknown fields and refuses future schemas', () => {
  expect(migrateMobilePushStore({ version: 0, future: { keep: true }, tokens: ['not-adopted'] })).toEqual({ version: 1, future: { keep: true }, tokens: ['not-adopted'], registrations: [] })
  expect(() => migrateMobilePushStore({ version: 2 })).toThrow()
})

test('tokens are encrypted at rest and ownership requires the verified remote device plus same token', () => {
  const f = fixture()
  writeFileSync(path.join(f.directory, 'mobile-push.json'), JSON.stringify({ version: 0, future: { keep: true } }))
  const registered = f.service.register(input(), { remoteDeviceId: 'device-a' })
  expect(registered.registered).toBe(true)
  expect(JSON.stringify(registered)).not.toContain(input().token)
  const raw = readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')
  expect(raw).not.toContain(input().token)
  expect(JSON.parse(raw).future).toEqual({ keep: true })
  expect(statSync(path.join(f.directory, 'mobile-push.json')).mode & 0o777).toBe(0o600)
  expect(f.service.unregister(registered.id!, input().token, { remoteDeviceId: 'device-b' })).toBe(false)
  expect(f.service.unregister(registered.id!, 'b'.repeat(64), { remoteDeviceId: 'device-a' })).toBe(false)
  expect(f.service.unregister(registered.id!, input().token, { remoteDeviceId: 'device-a' })).toBe(true)
})

test('push and activity actions bind the SDK instance across same-ID replacements', async () => {
  const f = fixture()
  f.service.register(input(), {})
  f.service.register(input({ token: 'c'.repeat(64), kind: 'liveActivity', deviceToken: 'b'.repeat(64),
    sessionId: 's', activityId: 'activity-a', name: 'AgentMatesTaskActivity' }), {})
  for (const [requestInstanceId, startedAt] of [['first', 100], ['first', 200], ['second', 200]] as const) {
    f.state([{ id: 's', activityState: 'waiting', requestId: 'same', toolName: 'Read', requestInstanceId, startedAt }])
    await f.service.tick()
  }
  const notifications = f.sent.filter(item => item.kind === 'notification')
  expect(notifications.map(item => item.payload.requestInstanceId)).toEqual(['first', 'second'])
  const activities = f.sent.filter(item => item.kind === 'liveActivity')
  expect(activities).toHaveLength(2)
  for (const [index, item] of activities.entries()) {
    const aps = item.payload.aps as { 'content-state': { props: string } }
    const props = JSON.parse(aps['content-state'].props)
    for (const url of [props.allowUrl, props.denyUrl]) {
      expect(new URL(url).searchParams.get('requestInstanceId')).toBe(index ? 'second' : 'first')
    }
  }
})

test('pushes authoritative transitions once and limits quick actions to ordinary pending tools', async () => {
  const f = fixture()
  f.service.register(input(), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  expect(f.sent).toHaveLength(0)
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash', preview: '等待工具权限确认' }]); await f.service.tick(); await f.service.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.payload).toMatchObject({ aps: { category: 'agentmatesTool' }, hostId: 'local-phone-host-a', sessionId: 's', requestId: 'q1', eventType: 'decision' })
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q2', toolName: 'AskUserQuestion' }]); await f.service.tick()
  expect(f.sent[1]?.payload.aps).toMatchObject({ category: 'agentmatesDecision' })
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([completed()]); await f.service.tick(); await f.service.tick()
  expect(f.sent).toHaveLength(3)
  expect(f.sent[2]?.payload.eventType).toBe('completed')
})

test('revocation and device expiry stop delivery; invalid provider tokens are removed', async () => {
  for (const reason of ['revoke', 'expire', 'invalid'] as const) {
    const f = fixture()
    f.service.register(input(), { remoteDeviceId: 'remote-device', remoteDeviceExpiresAt: Date.parse('2026-10-24T04:00:01Z') })
    if (reason === 'revoke') f.revoke()
    if (reason === 'expire') f.advance(1001)
    if (reason === 'invalid') f.transport.send = async () => 'invalidToken'
    f.state([{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }]); await f.service.tick()
    expect(f.sent).toHaveLength(0)
    expect(JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')).registrations).toEqual([])
  }
})

test('quiet hours respect timezone and midnight and suppress delivery', async () => {
  const quiet = input({ quietHours: { enabled: true, start: '22:00', end: '08:00' } })
  expect(inQuietHours(quiet, Date.parse('2026-10-24T15:00:00Z'))).toBe(true)
  expect(inQuietHours(quiet, Date.parse('2026-10-24T00:00:00Z'))).toBe(false)
  const f = fixture()
  f.service.register(input({ quietHours: { enabled: true, start: '00:00', end: '23:59' } }), {})
  f.state([{ id: 's', activityState: 'waiting' }]); await f.service.tick()
  expect(f.sent).toHaveLength(0)
})

test('Live Activity uses ActivityKit content state and sends end when its real run completes', async () => {
  const f = fixture()
  f.service.register(input({ kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'activity-a', name: 'AgentMatesTaskActivity', hostName: 'Computer A' }), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  const aps = f.sent[0]!.payload.aps as Record<string, unknown>
  expect(aps.event).toBe('update')
  const content = aps['content-state'] as { name: string; props: string }
  expect(content.name).toBe('AgentMatesTaskActivity')
  expect(JSON.parse(content.props)).toMatchObject({ hostName: 'Computer A', status: 'running', sessionId: 's' })
  f.state([completed()]); await f.service.tick()
  expect(f.sent[1]?.payload.aps).toMatchObject({ event: 'end' })
  const endContent = (f.sent[1]!.payload.aps as Record<string, unknown>)['content-state'] as { props: string }
  expect(JSON.parse(endContent.props).status).toBe('completed')
  expect(JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')).registrations).toEqual([])
})

test('errors expose no token and do not claim delivery', async () => {
  const f = fixture()
  f.transport.send = async () => { throw new Error(input().token) }
  f.service.register(input(), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'failed' }]); await f.service.tick()
  expect(f.service.status().error).toContain('投递失败')
  expect(JSON.stringify(f.service.status())).not.toContain(input().token)
})

test('initial idle and failed snapshots are not fabricated completion events', () => {
  expect(pushEvent(undefined, { id: 's', activityState: 'idle' })).toBeUndefined()
  expect(pushEvent(undefined, { id: 's', activityState: 'failed' })).toBeUndefined()
  expect(pushEvent({ id: 's', activityState: 'waiting' }, { id: 's', activityState: 'idle' })).toBeUndefined()
})

test('completion edges require explicit successful evidence and a changed valid timestamp', () => {
  const previous: MobileActivity = { id: 's', activityState: 'running' }
  for (const current of [
    { id: 's', activityState: 'idle' },
    { id: 's', activityState: 'review' },
    { id: 's', activityState: 'idle', terminalOutcome: 'stopped', completedAt: 100 },
    { id: 's', activityState: 'idle', terminalOutcome: 'failed', completedAt: 100 },
    ...[undefined, NaN, Infinity, 0, -1].map(completedAt => ({ id: 's', activityState: 'idle', terminalOutcome: 'completed', completedAt })),
  ] as MobileActivity[]) expect(pushEvent(previous, current)).not.toBe('completed')
  expect(pushEvent(undefined, completed())).toBeUndefined()
  expect(pushEvent(completed(), completed())).toBeUndefined()
  expect(pushEvent({ id: 's', activityState: 'idle' }, completed())).toBe('completed')
  expect(pushEvent(completed(100), completed(200))).toBe('completed')
})

test('idle, disappearance and stop never send a success notification', async () => {
  for (const terminal of [[], [{ id: 's', activityState: 'idle' }], [{ id: 's', activityState: 'idle', terminalOutcome: 'stopped' }]] as MobileActivity[][]) {
    const f = fixture()
    f.service.register(input(), {})
    f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
    f.state(terminal); await f.service.tick(); await f.service.tick()
    expect(f.sent).toEqual([])
  }
})

test('late durable success sends once after idle while initial historical success only establishes a baseline', async () => {
  const f = fixture()
  f.service.register(input(), {})
  f.state([completed(100)]); await f.service.tick()
  expect(f.sent).toEqual([])
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'idle' }]); await f.service.tick()
  expect(f.sent).toEqual([])
  f.state([completed(200)]); await f.service.tick(); await f.service.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.payload.eventType).toBe('completed')
})

test('unknown and stopped Live Activities end without a successful completed card', async () => {
  for (const terminal of [[], [{ id: 's', activityState: 'idle' }], [{ id: 's', activityState: 'idle', terminalOutcome: 'stopped' }]] as MobileActivity[][]) {
    const f = fixture()
    f.service.register(input({ kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'a', name: 'AgentMatesTaskActivity' }), {})
    f.state([{ id: 's', activityState: 'waiting', requestId: 'old', toolName: 'Bash' }]); await f.service.tick()
    f.state(terminal); await f.service.tick()
    const aps = f.sent[1]!.payload.aps as Record<string, unknown>
    expect(aps.event).toBe('end')
    const props = JSON.parse((aps['content-state'] as { props: string }).props)
    expect(props.status).not.toBe('completed')
    expect(props.allowUrl).toBeUndefined()
    expect(props.denyUrl).toBeUndefined()
    expect(aps['dismissal-date']).toBe(aps.timestamp)
  }
})

test('a failed completion delivery is cancelled when its successful evidence disappears or is stopped', async () => {
  for (const terminal of [[], [{ id: 's', activityState: 'idle', terminalOutcome: 'stopped' }]] as MobileActivity[][]) {
    const f = fixture()
    let attempts = 0
    f.transport.send = async () => { attempts++; throw new Error('offline') }
    f.service.register(input(), {})
    f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
    f.state([completed()]); await f.service.tick()
    expect(attempts).toBe(1)
    f.state(terminal); f.advance(5000); await f.service.tick()
    expect(attempts).toBe(1)
  }
})


test('revocation during summary lookup prevents any send and shutdown drains pending work', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'push-race-'))
  let resolve!: (value: { title: string }) => void
  let entered!: () => void
  const summaryStarted = new Promise<void>(done => { entered = done })
  let active = true
  const sent: PushDelivery[] = []
  const service = new MobilePushService({ directory, transport: { configured: () => true, send: async delivery => { sent.push(delivery); return 'sent' } }, activities: () => [{ id: 's', activityState: 'waiting' }], summary: () => new Promise(done => { resolve = done; entered() }) })
  service.start(() => active)
  try {
    service.register(input(), { remoteDeviceId: 'device' })
    const pending = service.tick()
    await summaryStarted
    active = false
    const stopped = service.stop()
    resolve({ title: 'session' })
    await Promise.all([pending, stopped])
    expect(sent).toEqual([])
  } finally { await service.stop(); rmSync(directory, { recursive: true, force: true }) }
})

test('v1 registration extensions survive reload and re-registration', () => {
  const f = fixture()
  const registered = f.service.register(input(), {})
  const file = path.join(f.directory, 'mobile-push.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.registrations[0].future = { keep: true }
  writeFileSync(file, JSON.stringify(stored))
  const next = new MobilePushService({ directory: f.directory, now: f.now, transport: f.transport, activities: () => [], summary: async () => null })
  expect(next.register(input(), {}).id).toBe(registered.id)
  expect(JSON.parse(readFileSync(file, 'utf8')).registrations[0].future).toEqual({ keep: true })
  void next.stop()
})

test.each(['renew', 'revoke', 'revoke device', 'expire'])('store migration blocks a cached %s after a future version replaces the file', async action => {
  const f = fixture()
  const phone = input()
  const receipt = f.service.register(phone, {})
  const file = path.join(f.directory, 'mobile-push.json')
  const original = readFileSync(file)
  const future = '{"version":2,"registrations":[],"future":true}'
  writeFileSync(file + '.new', future)
  renameSync(file + '.new', file)
  if (action === 'expire') {
    f.advance(receipt.expiresAt! - f.now())
    await f.service.tick()
    expect(f.service.status().error).toBeDefined()
  } else {
    const change = () => {
      if (action === 'renew') return f.service.register(phone, {})
      if (action === 'revoke') return f.service.unregister(receipt.id!, phone.token, {})
      return f.service.unregisterDevice(phone.token, phone.hostId, {})
    }
    expect(change).toThrow('Unsupported mobile push store version')
  }
  expect(readFileSync(file, 'utf8')).toBe(future)
  writeFileSync(file, original)
  expect(f.service.unregister(receipt.id!, phone.token, {})).toBe(true)
})

function secondWriter(f: ReturnType<typeof fixture>, now = f.now) {
  const service = new MobilePushService({
    directory: f.directory, now, transport: f.transport, activities: () => [], summary: async () => null,
  })
  cleanups.push(() => { void service.stop() })
  return service
}

test('two writers preserve other registrations and never restore revoked receipts from cache', async () => {
  const f = fixture()
  const first = f.service.register(input(), {})
  const other = secondWriter(f)
  const sibling = input({ token: 'b'.repeat(64), hostId: 'other' })
  const second = other.register(sibling, {})
  expect(f.service.register(input(), {}).id).toBe(first.id)
  expect(await f.service.sendTest(sibling.token, sibling.hostId, {})).toEqual({ status: 'sent' })
  expect(other.unregister(first.id!, input().token, {})).toBe(true)
  expect(f.service.register(input(), {}).id).not.toBe(first.id)
  expect(f.service.unregister(second.id!, sibling.token, {})).toBe(true)
})

test.each(['renewal', 'sibling'])('a late invalid-token response respects a concurrent %s from another writer', async change => {
  const f = fixture()
  const first = f.service.register(input(), {})
  const delayed = Promise.withResolvers<'invalidToken'>()
  f.transport.send = () => delayed.promise
  const pending = f.service.sendTest(input().token, input().hostId, {})
  const next = secondWriter(f).register(change === 'renewal' ? input() : input({ token: 'b'.repeat(64) }), {})
  expect(next.id === first.id).toBe(change === 'renewal')
  delayed.resolve('invalidToken')
  expect((await pending).status).toBe('failed')
  const stored = JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8'))
  expect(stored.registrations.map((row: { id: string }) => row.id)).toEqual([next.id])
})

test('a concurrent store change during registration aborts publication and permits a fresh retry', () => {
  const f = fixture()
  const original = f.service.register(input(), {})
  const file = path.join(f.directory, 'mobile-push.json')
  let replace = true
  const other = secondWriter(f, () => {
    if (replace) {
      replace = false
      writeFileSync(file, '{"version":1,"registrations":[],"other":true}')
    }
    return f.now()
  })
  expect(() => other.register(input(), {})).toThrow()
  expect(readFileSync(file, 'utf8')).toBe('{"version":1,"registrations":[],"other":true}')
  expect(readdirSync(f.directory).sort()).toEqual(['mobile-push.json', 'mobile-push.json.key'])
  expect(other.register(input(), {}).id).not.toBe(original.id)
  expect(JSON.parse(readFileSync(file, 'utf8')).other).toBe(true)
})

test('a competing store lock blocks revocation without consuming the receipt or releasing the lock', () => {
  const f = fixture()
  const receipt = f.service.register(input(), {})
  const file = path.join(f.directory, 'mobile-push.json')
  const before = readFileSync(file)
  mkdirSync(file + '.lock')
  try {
    expect(() => f.service.unregister(receipt.id!, input().token, {})).toThrow()
    expect(readFileSync(file)).toEqual(before)
  } finally {
    rmdirSync(file + '.lock')
  }
  expect(f.service.unregister(receipt.id!, input().token, {})).toBe(true)
})

test('store and registration extensions retain exact numbers across reorder and receipt replacement', () => {
  const f = fixture()
  const receipt = f.service.register(input(), {})
  const sibling = input({ token: 'b'.repeat(64), hostId: 'other' })
  f.service.register(sibling, {})
  const file = path.join(f.directory, 'mobile-push.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.counter = 'large'
  stored.registrations[0].future = { id: 'precise' }
  writeFileSync(file, JSON.stringify(stored).replace('"large"', '9007199254740993').replace('"precise"', '1.0000000000000001'))
  const next = secondWriter(f)
  expect(next.register(input(), {}).id).toBe(receipt.id)
  expect(next.register(input({ hostId: 'new-host' }), {}).id).not.toBe(receipt.id)
  expect(next.unregisterDevice(sibling.token, sibling.hostId, {})).toBe(1)
  const raw = readFileSync(file, 'utf8')
  expect(raw).toMatch(/"counter":\s*9007199254740993\b/)
  expect(raw).toMatch(/"future":\s*\{\s*"id":\s*1\.0000000000000001\b/)
})

test.each(['"version":1.0000000000000001', '"version":2,"version":1'])('store migration refuses an ambiguous schema %s', version => {
  const f = fixture()
  const file = path.join(f.directory, 'mobile-push.json')
  const raw = '{' + version + ',"registrations":[]}'
  writeFileSync(file, raw)
  expect(() => f.service.register(input(), {})).toThrow()
  expect(readFileSync(file, 'utf8')).toBe(raw)
  expect(readdirSync(f.directory)).toEqual(['mobile-push.json'])
})

test('a legacy receipt survives renewal and restart, then stops authorizing deletes after a host change', async () => {
  const f = fixture()
  const phone = input()
  f.service.register(phone, {})
  await f.service.stop()
  const file = path.join(f.directory, 'mobile-push.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  const oldId = '51'.repeat(32)
  stored.registrations[0].id = oldId
  stored.registrations[0].extension = { preserved: true }
  stored.future = { schema: 'unchanged' }
  writeFileSync(file, JSON.stringify(stored))
  const reopen = () => new MobilePushService({
    directory: f.directory, now: f.now, transport: f.transport, activities: () => [], summary: async () => null,
  })
  const first = reopen()
  let nextId: string
  try {
    f.advance(1000)
    const renewal = first.register({ ...phone, delivery: { timeSensitive: true } }, {})
    expect(renewal.id).toBe(oldId)
    expect(renewal.expiresAt).toBeGreaterThan(stored.registrations[0].expiresAt)
    expect(await first.sendTest(phone.token, phone.hostId, {})).toEqual({ status: 'sent' })
    nextId = first.register({ ...phone, hostId: 'b' }, {}).id!
    expect(nextId).not.toBe(oldId)
  } finally {
    await first.stop()
  }
  const second = reopen()
  try {
    expect(second.unregister(oldId, phone.token, {})).toBe(false)
    expect(second.register({ ...phone, hostId: 'b' }, {}).id).toBe(nextId)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.future).toEqual(stored.future)
    expect(saved.registrations).toMatchObject([{ id: nextId, hostId: 'b', extension: { preserved: true } }])
    expect(second.unregister(nextId, phone.token, {})).toBe(true)
  } finally {
    await second.stop()
  }
})

test.each(['single revoke', 'device revoke', 'expiry', 'invalid token'])('a receipt cannot be reused after %s', async reason => {
  const f = fixture()
  const phone = input()
  const receipt = f.service.register(phone, {})
  if (reason === 'single revoke') expect(f.service.unregister(receipt.id!, phone.token, {})).toBe(true)
  if (reason === 'device revoke') expect(f.service.unregisterDevice(phone.token, phone.hostId, {})).toBe(1)
  if (reason === 'expiry') f.advance(receipt.expiresAt! - f.now())
  if (reason === 'invalid token') {
    const send = f.transport.send
    f.transport.send = async () => 'invalidToken'
    expect((await f.service.sendTest(phone.token, phone.hostId, {})).status).toBe('failed')
    f.transport.send = send
  }
  const current = f.service.register(phone, {})
  expect(f.service.unregister(receipt.id!, phone.token, {})).toBe(false)
  expect(current.id).not.toBe(receipt.id)
  expect(f.service.register(phone, {}).id).toBe(current.id)
  expect(await f.service.sendTest(phone.token, phone.hostId, {})).toEqual({ status: 'sent' })
  expect(f.service.unregister(current.id!, phone.token, {})).toBe(true)
})

test('replacing the token and restoring it on a remote device retires only that device’s old receipt', () => {
  const f = fixture()
  const owner = { remoteDeviceId: 'one' }
  const other = { remoteDeviceId: 'two' }
  const sibling = f.service.register(input(), other)
  const first = f.service.register(input(), owner)
  const rotated = f.service.register(input({ token: 'c'.repeat(64) }), owner)
  const current = f.service.register(input(), owner)
  expect(f.service.unregister(first.id!, input().token, owner)).toBe(false)
  expect(f.service.unregister(rotated.id!, 'c'.repeat(64), owner)).toBe(false)
  expect(f.service.unregister(current.id!, input().token, other)).toBe(false)
  expect(f.service.unregister(current.id!, input().token, owner)).toBe(true)
  expect(f.service.unregister(sibling.id!, input().token, other)).toBe(true)
})

test.each(['replace', 'single revoke', 'device revoke'])('failed storage during %s leaves the committed receipt usable for retry', async action => {
  const f = fixture()
  const phone = input()
  const original = f.service.register(phone, {})
  const file = path.join(f.directory, 'mobile-push.json')
  const saved = readFileSync(file, 'utf8')
  const change = () => {
    if (action === 'replace') return f.service.register({ ...phone, hostId: 'b' }, {})
    if (action === 'single revoke') return f.service.unregister(original.id!, phone.token, {})
    return f.service.unregisterDevice(phone.token, phone.hostId, {})
  }
  // Make rename fail after the temporary file has been fully written.
  renameSync(file, file + '.saved')
  mkdirSync(file)
  try {
    expect(change).toThrow()
  } finally {
    rmdirSync(file)
    renameSync(file + '.saved', file)
  }
  expect(await f.service.sendTest(phone.token, phone.hostId, {})).toEqual({ status: 'sent' })
  expect(readFileSync(file, 'utf8')).toBe(saved)
  expect(readdirSync(f.directory).filter(name => name.endsWith('.tmp'))).toEqual([])
  expect(f.service.register(phone, {}).id).toBe(original.id)
  expect(change()).toBeTruthy()
  expect(f.service.unregister(original.id!, phone.token, {})).toBe(false)
  expect(await f.service.sendTest(phone.token, 'b', {})).toEqual({
    status: action === 'replace' ? 'sent' : 'noRegistration',
  })
})

test('a failed key read can recover and renew the committed receipt after the key is restored', async () => {
  const f = fixture()
  const receipt = f.service.register(input(), {})
  await f.service.stop()
  const keyFile = path.join(f.directory, 'mobile-push.json.key')
  const key = readFileSync(keyFile)
  const reopened = new MobilePushService({
    directory: f.directory, now: f.now, transport: f.transport, activities: () => [], summary: async () => null,
  })
  try {
    writeFileSync(keyFile, 'invalid')
    expect(() => reopened.register(input(), {})).toThrow('Invalid mobile push encryption key')
    writeFileSync(keyFile, key)
    expect(await reopened.sendTest(input().token, input().hostId, {})).toEqual({ status: 'sent' })
    expect(reopened.register(input(), {}).id).toBe(receipt.id)
  } finally {
    await reopened.stop()
  }
})

test('device unregister removes only its ordinary and linked Live Activity tokens and is idempotent', () => {
  const f = fixture()
  const ordinary = input()
  f.service.register(ordinary, {})
  f.service.register(input({ token: 'b'.repeat(64), deviceToken: ordinary.token, kind: 'liveActivity', sessionId: 's', activityId: 'a', name: 'AgentMatesTaskActivity' }), {})
  f.service.register(input({ token: 'c'.repeat(64), hostId: 'other-phone' }), {})
  expect(f.service.unregisterDevice(ordinary.token, 'wrong-host', {})).toBe(0)
  expect(f.service.unregisterDevice(ordinary.token, ordinary.hostId, { remoteDeviceId: 'wrong-owner' })).toBe(0)
  expect(f.service.unregisterDevice(ordinary.token, ordinary.hostId, {})).toBe(2)
  expect(f.service.unregisterDevice(ordinary.token, ordinary.hostId, {})).toBe(0)
  const stored = JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8'))
  expect(stored.registrations.map((row: { hostId: string }) => row.hostId)).toEqual(['other-phone'])
  expect(JSON.stringify(stored)).not.toContain(ordinary.token)
})

test('a LAN Live Activity can unregister itself using its own token without touching the parent device', () => {
  const f = fixture()
  const ordinary = f.service.register(input(), {})
  const activityToken = 'b'.repeat(64)
  const activity = f.service.register(input({ token: activityToken, deviceToken: input().token, kind: 'liveActivity', sessionId: 's', activityId: 'a', name: 'AgentMatesTaskActivity' }), {})
  expect(f.service.unregister(activity.id!, input().token, {})).toBe(false)
  expect(f.service.unregister(activity.id!, activityToken, { remoteDeviceId: 'wrong-owner' })).toBe(false)
  expect(f.service.unregister(activity.id!, activityToken, {})).toBe(true)
  expect(JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')).registrations.map((row: { id: string }) => row.id)).toEqual([ordinary.id])
})

test('transient delivery failure retries the same pending decision once without replaying a replaced request', async () => {
  const f = fixture()
  let attempts = 0
  f.transport.send = async delivery => { attempts++; if (attempts === 1) throw new Error('temporary network failure'); f.sent.push(delivery); return 'sent' }
  f.service.register(input(), {})
  f.state([{ id: 's', activityState: 'waiting', requestId: 'still-pending', toolName: 'Bash' }])
  await f.service.tick()
  expect(attempts).toBe(1)
  await f.service.tick()
  expect(attempts).toBe(1)
  f.advance(5000); await f.service.tick(); await f.service.tick()
  expect(attempts).toBe(2)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.payload.requestId).toBe('still-pending')
  f.transport.send = async () => { attempts++; throw new Error('offline') }
  f.state([{ id: 's', activityState: 'waiting', requestId: 'old-request', toolName: 'Bash' }]); await f.service.tick()
  f.advance(6000); f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  expect(attempts).toBe(3)
})

test('completion retries retain explicit durable evidence; stalled work sends one error edge', async () => {
  const f = fixture()
  let attempts = 0
  f.transport.send = async delivery => { attempts++; if (attempts === 1) throw new Error('offline'); f.sent.push(delivery); return 'sent' }
  f.service.register(input(), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([completed()]); await f.service.tick()
  f.advance(5000); await f.service.tick()
  expect(f.sent[0]?.payload.eventType).toBe('completed')
  f.state([{ id: 's', activityState: 'running', stalled: true }]); await f.service.tick(); await f.service.tick()
  expect(f.sent[1]?.payload.aps).toMatchObject({ alert: { body: '超过 5 分钟没有进展，请打开查看' } })
  expect(f.sent).toHaveLength(2)
})

test('stop drains a pending async activity lookup without publishing its late result', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'push-async-stop-'))
  const sent: PushDelivery[] = []
  let resolve!: (value: MobileActivity[]) => void
  const service = new MobilePushService({ directory, transport: { configured: () => true, send: async delivery => { sent.push(delivery); return 'sent' } }, activities: () => new Promise(done => { resolve = done }), summary: async () => null })
  try {
    service.register(input(), {})
    const pending = service.tick()
    const stopped = service.stop()
    resolve([{ id: 's', activityState: 'waiting', requestId: 'stale-request' }])
    await Promise.all([pending, stopped])
    expect(sent).toEqual([])
  } finally { await service.stop(); rmSync(directory, { recursive: true, force: true }) }
})

test('completion is rechecked against the async durable snapshot before delivery', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'push-completion-race-'))
  const sent: PushDelivery[] = []
  let current: MobileActivity[] = [{ id: 's', activityState: 'running' }]
  const service = new MobilePushService({ directory, transport: { configured: () => true, send: async delivery => { sent.push(delivery); return 'sent' } }, activities: async () => current, summary: async () => {
    current = [{ id: 's', activityState: 'idle', terminalOutcome: 'stopped' }]
    return null
  } })
  try {
    service.register(input(), {})
    await service.tick()
    current = [completed()]
    await service.tick()
    expect(sent).toEqual([])
  } finally { await service.stop(); rmSync(directory, { recursive: true, force: true }) }
})

test('Live Activity initial update retries and heartbeats extend its truthful freshness', async () => {
  const f = fixture()
  let attempts = 0
  f.transport.send = async delivery => { attempts++; if (attempts === 1) throw new Error('offline'); f.sent.push(delivery); return 'sent' }
  f.service.register(input({ kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'activity', name: 'AgentMatesTaskActivity' }), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.advance(5000); await f.service.tick()
  expect(f.sent).toHaveLength(1)
  f.advance(59000); await f.service.tick()
  expect(f.sent).toHaveLength(1)
  f.advance(1000); await f.service.tick()
  expect(f.sent).toHaveLength(2)
  expect((f.sent[1]!.payload.aps as Record<string, number>)['stale-date']).toBeGreaterThan((f.sent[0]!.payload.aps as Record<string, number>)['stale-date']!)
})

test('Live Activity counts waiting work and never restores expired or preference-blocked quick actions', async () => {
  for (const reason of ['enabled', 'preferences', 'quiet', 'expired'] as const) {
    const f = fixture()
    f.service.register(input({ kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'a', name: 'AgentMatesTaskActivity',
      ...(reason === 'preferences' ? { preferences: { decisions: false, errors: true, completed: true } } : {}),
      ...(reason === 'quiet' ? { quietHours: { enabled: true, start: '00:00', end: '23:59' } } : {}),
    }), {})
    f.state([{ id: 's', activityState: 'waiting', requestId: 'permission', toolName: 'Bash', ...(reason === 'expired' ? { autoAnswerDeadline: 1 } : {}) }])
    await f.service.tick()
    const content = (f.sent[0]!.payload.aps as Record<string, unknown>)['content-state'] as { props: string }
    const props = JSON.parse(content.props)
    expect(props.activeCount).toBe(1)
    expect(typeof props.allowUrl === 'string').toBe(reason === 'enabled')
    expect(typeof props.denyUrl === 'string').toBe(reason === 'enabled')
  }
})

const androidToken = 'f'.repeat(64)
const android = (extra: Partial<PushInput> = {}) => input({ platform: 'android', token: androidToken, ...extra })
const channelOf = (delivery: PushDelivery) => ((delivery.payload.android as { notification: { channel_id: string } }).notification.channel_id)
const live = (extra: Partial<PushInput> = {}) => input({ kind: 'liveActivity', deviceToken: 'b'.repeat(64), sessionId: 's', activityId: 'activity-a', name: 'AgentMatesTaskActivity', ...extra })
const props = (delivery: PushDelivery) => JSON.parse(((delivery.payload.aps as Record<string, unknown>)['content-state'] as { props: string }).props) as Record<string, unknown>

function notice(runId: string, completedAt: number, status: ScheduledRunNotice['status'] = 'completed', notify = true): ScheduledRunNotice {
  return { runId, completedAt, status, notify }
}

test('the same Android token cannot keep a desktop receipt after switching to direct delivery', async () => {
  const f = fixture()
  await f.service.stop()
  const push = new MobilePushService({
    directory: f.directory, now: f.now, transport: f.transport, pull: async () => [],
    activities: () => [], summary: async () => null,
  })
  try {
    const phone = android({ token: pullToken })
    const pull = push.register({ ...phone, provider: 'desktop' }, {})
    const direct = push.register(phone, {})
    expect(push.unregister(pull.id!, phone.token, {})).toBe(false)
    expect(await push.pull(phone.token, undefined, {}, new AbortController().signal)).toBeUndefined()
    expect(await push.sendTest(phone.token, phone.hostId, {})).toEqual({ status: 'sent' })
    expect(f.sent[0]!.provider).toBeUndefined()
    expect(push.unregister(direct.id!, phone.token, {})).toBe(true)
  } finally {
    await push.stop()
  }
})

test('Live Activity renewal keeps its receipt until the activity or host changes and leaves ordinary pushes alone', () => {
  const f = fixture()
  const phone = input()
  const activity = live({ deviceToken: phone.token, token: 'c'.repeat(64) })
  const ordinary = f.service.register(phone, {})
  const first = f.service.register(activity, {})
  expect(f.service.register({ ...activity, hostName: 'renamed' }, {}).id).toBe(first.id)
  const second = f.service.register({ ...activity, activityId: 'new-activity' }, {})
  expect(f.service.unregister(first.id!, activity.token, {})).toBe(false)
  const moved = f.service.register({ ...activity, activityId: 'new-activity', hostId: 'b' }, {})
  expect(f.service.unregister(second.id!, activity.token, {})).toBe(false)
  expect(f.service.unregister(moved.id!, phone.token, {})).toBe(false)
  expect(f.service.unregister(moved.id!, activity.token, {})).toBe(true)
  expect(f.service.unregister(ordinary.id!, phone.token, {})).toBe(true)
})

test('a late invalid-token test response cannot erase the renewed scheduled delivery baseline', async () => {
  const f = fixture()
  const original = f.service.register(input(), {})
  await f.service.tick()
  const send = f.transport.send
  const delayed = Promise.withResolvers<'invalidToken'>()
  f.transport.send = () => delayed.promise
  const pending = f.service.sendTest(input().token, input().hostId, {})
  const renewed = f.service.register(input(), {})
  f.transport.send = send
  delayed.resolve('invalidToken')
  expect((await pending).status).toBe('failed')
  expect(renewed.id).toBe(original.id)
  f.advance(5000)
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('new', f.now())] }])
  await f.service.tick()
  await f.service.tick()
  expect(f.sent.map(delivery => delivery.payload.runId)).toEqual(['new'])
})

test('scheduled runs establish a registration baseline and deliver each new result once per session and phone', async () => {
  const f = fixture()
  f.service.register(android({ delivery: { channels: 'split' } }), {})
  const baseline = f.now()
  const history = notice('history', baseline)
  f.state([{ ...completed(baseline), scheduledResult: true, scheduledRuns: [history] }])
  await f.service.tick()
  expect(f.sent).toHaveLength(0)

  f.advance(5000)
  const first = notice('R_one', baseline + 1)
  const second = notice('R-two', baseline + 1, 'failed')
  const latest = notice('R3', f.now(), 'timeout')
  const results: MobileActivity[] = [
    { id: 's', activityState: 'failed', scheduledResult: true, scheduledRuns: [history, first, second, latest] },
    { id: 'new', activityState: 'idle', scheduledRuns: [notice('pre-registration', baseline - 1), first] },
  ]
  f.state(results)
  f.service.register(input({ hostId: 'second-host' }), {})
  await f.service.tick()
  await f.service.tick()
  expect(f.sent.map(item => item.payload.data)).toEqual([
    { hostId: 'local-phone-host-a', sessionId: 's', eventType: 'completed', runId: 'R_one' },
    { hostId: 'local-phone-host-a', sessionId: 's', eventType: 'error', runId: 'R-two' },
    { hostId: 'local-phone-host-a', sessionId: 's', eventType: 'error', runId: 'R3' },
    { hostId: 'local-phone-host-a', sessionId: 'new', eventType: 'completed', runId: 'R_one' },
  ])
  expect(f.sent.map(channelOf)).toEqual(['agentmates-completed', 'agentmates-errors', 'agentmates-errors', 'agentmates-completed'])

  f.state([])
  await f.service.tick()
  f.advance(5000)
  f.state([{ ...completed(f.now()), scheduledResult: true, scheduledRuns: [first, notice('next', f.now())] }])
  await f.service.tick()
  expect(f.sent).toHaveLength(6)
  expect(f.sent[4]?.payload.data).toEqual({ hostId: 'local-phone-host-a', sessionId: 's', eventType: 'completed', runId: 'next' })
  expect(f.sent[5]?.payload).toMatchObject({ hostId: 'second-host', sessionId: 's', eventType: 'completed', runId: 'next', aps: { category: 'agentmatesResult' } })
})

test('scheduled Expo and desktop results carry only a valid run target even alongside a tool decision', async () => {
  let now = Date.parse('2026-10-24T04:00:00Z')
  const f = relayFixture(() => now)
  f.service.register(input({ provider: 'expo', token: expoToken, delivery: { timeSensitive: true } }), {})
  f.service.register(android({ provider: 'desktop', token: pullToken, delivery: { channels: 'split' } }), {})
  await f.service.tick()
  now += 5000
  const runId = 'A'.repeat(200)
  const silent = notice('silent', now, 'completed', false)
  const row: MobileActivity = {
    id: 's', activityState: 'waiting', requestId: 'approve', requestInstanceId: 'instance', toolName: 'Bash',
    preview: 'private command', scheduledResult: true, scheduledRuns: [
      silent, ...['', 'bad/id', 'a b', 'z'.repeat(201)].map(id => notice(id, now)),
      notice('bad-time', Infinity), notice(runId, now, 'timeout'), notice(runId, now, 'timeout'),
    ],
  }
  f.state([row])
  await f.service.tick()
  f.state([{ ...row, scheduledRuns: [{ ...silent, notify: true }] }])
  await f.service.tick()
  const pulled = await f.service.pull(pullToken, undefined, {}, new AbortController().signal)
  expect(f.sent.map(item => item.payload.categoryId)).toEqual(['agentmatesTool', 'agentmatesResult'])
  expect(pulled?.map(item => item.category)).toEqual(['agentmatesTool', 'agentmatesResult'])
  for (const result of [f.sent[1]!.payload, pulled![1]!]) {
    expect(result.data).toEqual({ hostId: 'local-phone-host-a', sessionId: 's', eventType: 'error', runId })
    expect(result.interruptionLevel).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('private command')
    expect(JSON.stringify(result)).not.toContain('fixture session')
  }
  expect(pulled![1]!.channelId).toBe('agentmates-errors')
})

test('desktop removes an unacknowledged scheduled completion on renewal and keeps the approval and its ACK', async () => {
  let now = Date.parse('2026-10-24T04:00:00Z')
  const f = relayFixture(() => now)
  const phone = android({ provider: 'desktop', token: pullToken })
  const pull = (ack?: string) => f.service.pull(pullToken, ack, {}, new AbortController().signal)
  f.service.register(phone, {})
  await f.service.tick()
  now += 5000
  f.state([{ id: 's', activityState: 'waiting', requestId: 'approve', scheduledRuns: [notice('result', now)] }])
  await f.service.tick()
  const queued = await pull()
  expect(queued).toMatchObject([{ data: { requestId: 'approve' } }, { data: { runId: 'result' } }])
  f.service.register({ ...phone, preferences: { ...phone.preferences, completed: false } }, {})
  expect(await pull()).toEqual([queued![0]!])
  f.service.register(phone, {})
  expect(await pull()).toEqual([queued![0]!])
  expect(await pull(queued![0]!.id)).toEqual([])
})

test.each(['disabled', 'quiet', 'quiet while asleep', 'host changed', 'registered again'])('desktop permanently retires pending alerts when %s and still allows an explicit test', async reason => {
  let now = Date.parse('2026-10-24T04:00:00Z')
  const f = relayFixture(() => now)
  const owner = { remoteDeviceId: 'paired' }
  const phone = android({ provider: 'desktop', token: pullToken, quietHours: { enabled: true, start: '12:01', end: '12:02' } })
  const pull = () => f.service.pull(pullToken, undefined, owner, new AbortController().signal)
  f.service.register(phone, owner)
  await f.service.tick()
  now += 5000
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q', scheduledRuns: [notice('ok', now), notice('failure', now, 'failed')] }])
  await f.service.tick()
  expect(await pull()).toHaveLength(3)
  if (reason === 'disabled') {
    f.service.register({ ...phone, preferences: { completed: false, decisions: false, errors: false } }, owner)
    f.service.register(phone, owner)
  }
  if (reason === 'registered again') {
    expect(f.service.unregisterDevice(pullToken, phone.hostId, owner)).toBe(1)
    f.service.register(phone, owner)
  }
  if (reason === 'host changed') {
    f.service.register({ ...phone, hostId: 'another' }, owner)
    f.service.register(phone, owner)
  }
  if (reason === 'quiet' || reason === 'quiet while asleep') {
    now += 55_000
    if (reason === 'quiet') expect(await pull()).toEqual([])
    else await f.service.tick()
    now += 60_000
  }
  expect(await pull()).toEqual([])
  f.service.register({ ...phone, preferences: { completed: false, decisions: false, errors: false },
    quietHours: { enabled: true, start: '00:00', end: '00:00' } }, owner)
  expect(await f.service.sendTest(pullToken, phone.hostId, owner)).toEqual({ status: 'sent' })
  expect(await pull()).toMatchObject([{ data: { eventType: 'test', hostId: phone.hostId } }])
})

test('desktop renewals during a long poll cannot return stale results or stop the valid listener', async () => {
  let now = Date.parse('2026-10-24T04:00:00Z')
  const f = relayFixture(() => now)
  const phone = android({ provider: 'desktop', token: pullToken })
  f.service.register(phone, {})
  await f.service.tick()
  now += 5000
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('pending', now)] }])
  await f.service.tick()
  const pending = f.service.pull(pullToken, undefined, {}, new AbortController().signal)
  f.service.register({ ...phone, preferences: { ...phone.preferences, completed: false } }, {})
  f.service.register(phone, {})
  expect(await pending).toEqual([])
  expect(await f.service.pull(pullToken, undefined, {}, new AbortController().signal)).toEqual([])
})

test('desktop same-token pairings cannot pull or acknowledge another registration’s alerts', async () => {
  let now = Date.parse('2026-10-24T04:00:00Z')
  const f = relayFixture(() => now)
  const first = { remoteDeviceId: 'phone-a' }
  const second = { remoteDeviceId: 'phone-b' }
  const phone = android({ provider: 'desktop', token: pullToken })
  const pull = (owner: typeof first, ack?: string) => f.service.pull(pullToken, ack, owner, new AbortController().signal)
  f.service.register(phone, first)
  await f.service.tick()
  now += 5000
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('first-only', now)] }])
  await f.service.tick()
  const pending = await pull(first)
  expect(pending).toHaveLength(1)
  f.service.register(phone, second)
  expect(await pull(second)).toEqual([])
  expect(await f.service.sendTest(pullToken, phone.hostId, second)).toEqual({ status: 'sent' })
  expect(await pull(first)).toEqual(pending)
  const testAlert = await pull(second, pending![0]!.id)
  expect(testAlert).toMatchObject([{ data: { eventType: 'test' } }])
  expect(await pull(second, testAlert![0]!.id)).toEqual([])
  expect(await pull(first)).toEqual(pending)
})

test('scheduled retries follow the exact failed run independently of the session and stop after three attempts', async () => {
  const f = fixture()
  const attempts: unknown[] = []
  const send = f.transport.send
  f.transport.send = async delivery => {
    const target = delivery.payload.runId ?? delivery.payload.requestId
    const first = !attempts.includes(target)
    attempts.push(target)
    if (target === 'limit' || first && target !== 'ok') throw new PushDeliveryRejectedError('APNs rejected delivery (503)')
    return send(delivery)
  }
  f.service.register(input(), {})
  await f.service.tick()
  f.advance(5000)
  const at = f.now()
  const runs = ['ok', 'retry', 'limit', 'removed', 'muted', 'changed', 'retimed'].map(id => notice(id, at))
  const approval: MobileActivity = { id: 's', activityState: 'waiting', requestId: 'approval', scheduledRuns: runs }
  f.state([approval])
  await f.service.tick()
  expect(attempts).toEqual(['approval', 'ok', 'retry', 'limit', 'removed', 'muted', 'changed', 'retimed'])
  f.advance(4999)
  f.state([{ ...approval, scheduledRuns: [
    ...runs.slice(0, 3), notice('muted', at, 'completed', false), notice('changed', at, 'failed'), notice('retimed', at + 1),
  ] }])
  await f.service.tick()
  expect(attempts).toHaveLength(8)
  f.advance(1)
  f.state([approval])
  await f.service.tick()
  expect(attempts.slice(8)).toEqual(['approval', 'retry', 'limit'])
  expect(f.sent.map(item => item.payload.runId ?? item.payload.requestId)).toEqual(['ok', 'approval', 'retry'])
  f.state([{ id: 's', activityState: 'running', scheduledRuns: runs }])
  f.advance(9999)
  await f.service.tick()
  expect(attempts).toHaveLength(11)
  f.advance(1)
  await f.service.tick()
  f.advance(20000)
  await f.service.tick()
  expect(attempts.slice(11)).toEqual(['limit'])
})

test.each([
  { channel: 'APNs', phone: input(), rejected: 'APNs rejected delivery (503)', unknown: 'APNs delivery timed out' },
  { channel: 'FCM', phone: android(), rejected: 'FCM rejected delivery (503)', unknown: 'fetch failed' },
  { channel: 'Expo', phone: input({ provider: 'expo', token: expoToken }), rejected: 'Expo push rejected delivery (MessageRateExceeded)', unknown: 'Expo push rejected delivery (invalid response)' },
])('scheduled $channel retries only explicit rejections and retires invalid tokens', async ({ phone, rejected, unknown }) => {
  const f = fixture()
  const attempts: unknown[] = []
  f.service.register(phone, {})
  await f.service.tick()
  f.advance(5000)
  const at = f.now()
  f.transport.send = async ({ payload }) => {
    const { runId } = (payload.data ?? payload) as Record<string, string>
    attempts.push(runId)
    if (runId === 'unknown') throw new Error(unknown)
    if (runId === 'refused' && attempts.length === 1) throw new PushDeliveryRejectedError(rejected)
    return runId === 'invalid' ? 'invalidToken' : 'sent'
  }
  const runs = [notice('refused', at), notice('unknown', at)]
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: runs }])
  await f.service.tick()
  f.advance(5000)
  await f.service.tick()
  expect(attempts).toEqual(['refused', 'unknown', 'refused'])
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('invalid', f.now()), notice('next', f.now())] }])
  await f.service.tick()
  await f.service.tick()
  expect(attempts.slice(3)).toEqual(['invalid'])
  expect(f.service.unregisterDevice(phone.token, phone.hostId, {})).toBe(0)
})

test('scheduled Expo retries require a rejection receipt even when an ordinary error has identical text', async () => {
  const f = fixture()
  const attempts: string[] = []
  const expo = new ExpoPushTransport({ fetch: async (_url, init) => {
    const [{ data }] = JSON.parse(String(init.body))
    const target = data.runId ?? data.requestId
    const retry = attempts.includes(target)
    attempts.push(target)
    if (retry) return Response.json({ data: [{ status: 'ok' }] })
    if (target === 'http') return new Response(null, { status: 503 })
    if (target === 'ticket') return Response.json({ data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }] })
    if (target === 'no-code') return Response.json({ data: [{ status: 'error' }] })
    if (target === 'lost') return new Response('incomplete response')
    if (target === 'malformed') return Response.json({ data: [{ details: { error: 'MessageRateExceeded' } }] })
    throw new Error('Expo push rejected delivery (MessageRateExceeded)')
  } })
  f.transport.send = delivery => expo.send(delivery)
  f.service.register(input({ provider: 'expo', token: expoToken }), {})
  await f.service.tick()
  f.advance(5000)
  const ids = ['http', 'ticket', 'no-code', 'lost', 'malformed', 'plain']
  f.state([{ id: 's', activityState: 'waiting', requestId: 'approval', scheduledRuns: ids.map(id => notice(id, f.now())) }])
  await f.service.tick()
  expect(attempts).toEqual(['approval', ...ids])
  f.advance(5000)
  await f.service.tick()
  expect(attempts.slice(7)).toEqual(['approval', 'http', 'ticket', 'no-code'])
})

test.each([
  { reason: 'gateway timeout', response: () => new Response(null, { status: 504 }), count: 1, registered: true },
  { reason: 'lost response', response: () => { throw new Error('timed out') }, count: 1, registered: true },
  { reason: 'incomplete token receipt', response: () => Response.json({ data: [{ details: { error: 'DeviceNotRegistered' } }] }), count: 1, registered: true },
  { reason: 'confirmed dead token', response: () => Response.json({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }), count: 1, registered: false },
  { reason: 'confirmed rejection', response: () => Response.json({ data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }] }), count: 2, registered: true },
])('scheduled Expo attempts and registration after $reason', async ({ response, count, registered }) => {
  const f = fixture()
  let attempts = 0
  const expo = new ExpoPushTransport({ fetch: async () => {
    attempts++
    return attempts === 1 ? response() : Response.json({ data: [{ status: 'ok' }] })
  } })
  f.transport.send = delivery => expo.send(delivery)
  const phone = input({ provider: 'expo', token: expoToken })
  f.service.register(phone, {})
  await f.service.tick()
  f.advance(5000)
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('once', f.now())] }])
  await f.service.tick()
  f.advance(5000)
  await f.service.tick()
  f.advance(10_000)
  await f.service.tick()
  expect({ attempts, registered: f.service.unregisterDevice(phone.token, phone.hostId, {}) === 1 }).toEqual({ attempts: count, registered })
})

test('scheduled runs stay seen across quiet hours and preference changes, including late history', async () => {
  const f = fixture()
  const start = f.now() // 12:00 in Shanghai
  const quietHours = { enabled: true, start: '12:01', end: '12:02' }
  const configure = (completed: boolean, errors: boolean) => f.service.register(input({
    quietHours, preferences: { decisions: true, completed, errors },
  }), {})
  configure(false, true)
  await f.service.tick()
  f.advance(5000)
  const muted = notice('disabled', f.now())
  const allowed = notice('error', f.now(), 'failed')
  f.state([{ ...completed(f.now()), scheduledResult: true, scheduledRuns: [muted, allowed] }])
  await f.service.tick()
  expect(f.sent.map(item => item.payload.runId)).toEqual(['error'])
  f.advance(55_000)
  const quiet = notice('quiet', f.now(), 'timeout')
  f.state([{ id: 's', activityState: 'failed', scheduledResult: true, scheduledRuns: [quiet] }])
  await f.service.tick()
  configure(true, false)
  f.advance(60_001)
  const runs = [muted, allowed, notice('disabled-late', start + 30_000), quiet, notice('quiet-late', start + 119_999),
    notice('fresh', f.now()), notice('disabled-error', f.now(), 'timeout')]
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: runs }])
  await f.service.tick()
  configure(true, true)
  await f.service.tick()
  expect(f.sent.map(item => item.payload.runId)).toEqual(['error', 'fresh'])
})

test.each(['listener', 'provider', 'listener and snapshot'])('scheduled history and retries expire across a %s outage while approvals still catch up', async outage => {
  let online = true
  const f = fixture(true, () => {
    if (!online && outage === 'listener and snapshot') throw new Error('activity snapshot unavailable')
  })
  f.service.start(() => outage === 'provider' || online, () => true)
  f.transport.configured = () => outage !== 'provider' || online
  f.service.register(input(), { remoteDeviceId: 'phone' })
  await f.service.tick()
  f.advance(5000)
  const pending = notice('retry', f.now())
  f.state([{ id: 's', activityState: 'running', scheduledRuns: [pending] }])
  const send = f.transport.send
  f.transport.send = async () => { throw new PushDeliveryRejectedError('APNs rejected delivery (503)') }
  await f.service.tick()
  expect(f.service.status().error).toContain('投递失败')
  f.transport.send = send
  online = false
  f.advance(5000)
  const waiting: MobileActivity = { id: 's', activityState: 'waiting', requestId: 'q', scheduledRuns: [pending, notice('offline', f.now())] }
  f.state([waiting])
  await f.service.tick()
  expect(f.sent).toEqual([])
  online = true
  f.advance(5000)
  const runs = [...waiting.scheduledRuns!, notice('before-recovery', f.now() - 1)]
  f.state([{ ...waiting, scheduledRuns: runs }])
  await f.service.tick()
  f.advance(5000)
  f.state([{ ...waiting, scheduledRuns: [...runs, notice('after-recovery', f.now())] }])
  await f.service.tick()
  expect(f.sent.map(item => item.payload.runId ?? item.payload.requestId)).toEqual(['q', 'after-recovery'])
})

test('scheduled attribution cancels an ordinary terminal retry but keeps team, stall, later foreground and Live Activity events', async () => {
  const f = fixture()
  f.service.register(input(), {})
  const failed: MobileActivity = { id: 's', activityState: 'failed' }
  const running: MobileActivity = { id: 's', activityState: 'running' }
  const send = f.transport.send
  for (const terminal of [failed, completed(f.now())]) {
    f.state([running])
    await f.service.tick()
    f.transport.send = async () => { throw new Error('refused') }
    f.state([terminal])
    await f.service.tick()
    f.transport.send = send
    f.advance(5000)
    f.state([{ ...terminal, scheduledResult: true, scheduledRuns: [notice('none', f.now(), 'completed', false)] }])
    await f.service.tick()
  }
  expect(f.sent).toEqual([])
  f.service.register(live(), {})
  f.state([{ id: 's', activityState: 'waiting', decision: 'team_plan', scheduledResult: true, scheduledRuns: [notice('team', f.now())] }])
  await f.service.tick()
  f.state([{ ...running, stalled: true, scheduledResult: true, scheduledRuns: [notice('stall', f.now())] }])
  await f.service.tick()
  f.state([{ ...completed(f.now()), scheduledResult: true, scheduledRuns: [notice('done', f.now())] }])
  await f.service.tick()
  f.advance(5000)
  f.state([{ ...completed(f.now()), scheduledRuns: [notice('other', f.now())] }])
  await f.service.tick()
  const ordinary = f.sent.filter(item => item.kind === 'notification')
  expect(ordinary.map(item => item.payload.runId ?? item.payload.eventType)).toEqual([
    'decision', 'team', 'error', 'stall', 'done', 'completed', 'other',
  ])
  const updates = f.sent.filter(item => item.kind === 'liveActivity')
  expect(updates.map(item => props(item).status)).toEqual(['waiting', 'running', 'completed'])
  expect(updates.map(item => item.payload.runId)).toEqual([undefined, undefined, undefined])
  expect(updates[2]!.payload.aps).toMatchObject({ event: 'end' })
})

test.each(['quiet', 'replaced', 'revoked', 'expired', 'stopped'])('scheduled delivery rechecks the phone immediately before sending when %s', async reason => {
  let onRead: (() => void) | undefined
  let stopped: Promise<void> | undefined
  const f = fixture(true, () => onRead?.())
  const owner = { remoteDeviceId: 'phone', remoteDeviceExpiresAt: f.now() + 180_000 }
  f.service.register(input({ quietHours: { enabled: true, start: '12:01', end: '12:02' } }), owner)
  await f.service.tick()
  f.advance(5000)
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('pending', f.now())] }])
  const pending = f.service.tick()
  // tick reads its snapshot synchronously. Race only the pre-send read.
  onRead = () => {
    if (reason === 'quiet') f.advance(55_000)
    if (reason === 'replaced') f.service.register(input({ hostId: 'replacement' }), owner)
    if (reason === 'revoked') f.revoke()
    if (reason === 'expired') f.advance(175_000)
    if (reason === 'stopped') stopped = f.service.stop()
  }
  await pending
  await stopped
  onRead = undefined
  f.advance(60_000)
  await f.service.tick()
  expect(f.sent).toEqual([])
})

test('scheduled preflight requires the same bound session, terminal result and affirmative decision', async () => {
  const f = fixture()
  f.service.register(input(), {})
  await f.service.tick()
  f.advance(5000)
  const at = f.now()
  const runs = ['gone', 'different-session', 'changed', 'retimed', 'muted', 'mixed', 'ok'].map(id => notice(id, at))
  const row: MobileActivity = { id: 's', activityState: 'running', scheduledRuns: runs }
  f.state([row, { ...row, id: '', scheduledRuns: [notice('unbound', at)] }])
  const pending = f.service.tick()
  f.state([
    { ...row, scheduledRuns: [
      notice('changed', at, 'failed'), notice('retimed', at + 1), notice('muted', at, 'completed', false),
      notice('mixed', at), notice('mixed', at, 'completed', false), notice('ok', at),
    ] },
    { ...row, id: 'other', scheduledRuns: [notice('different-session', at)] },
    { ...row, id: '', scheduledRuns: [notice('unbound', at)] },
  ])
  await pending
  f.state([row])
  await f.service.tick()
  expect(f.sent.map(item => item.payload.runId)).toEqual(['ok'])
})

test('scheduled runs keep a legacy phone baseline on refresh and reset it on expiry, host replacement and restart', async () => {
  const f = fixture()
  const owner = { remoteDeviceId: 'phone' }
  const expiring = { ...owner, remoteDeviceExpiresAt: f.now() + 10_000 }
  const observe = async (runId: string) => {
    f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice(runId, f.now())] }])
    await f.service.tick()
    f.advance(5000)
  }
  f.service.register(android(), expiring)
  await observe('baseline')
  f.service.register(android(), expiring)
  await observe('refresh')
  f.service.register(android(), owner)
  await observe('expired')
  f.service.register(android({ hostId: 'another' }), owner)
  await observe('replacement')
  await f.service.stop()
  f.service.start(() => true)
  await observe('restart')
  await observe('fresh')
  expect(f.sent.map(item => item.payload.data)).toEqual([
    { hostId: 'local-phone-host-a', sessionId: 's', runId: 'refresh', eventType: 'completed' },
    { hostId: 'another', sessionId: 's', runId: 'fresh', eventType: 'completed' },
  ])
  expect(f.sent.map(channelOf)).toEqual(['cc-haha', 'cc-haha'])
})

test('a scheduled run interrupted by an identical phone renewal is verified again on the current registration', async () => {
  let refresh = false
  const f = fixture(true, () => {
    if (refresh) f.service.register(input(), {})
  })
  f.service.register(input(), {})
  await f.service.tick()
  f.advance(5000)
  f.state([{ id: 's', activityState: 'idle', scheduledRuns: [notice('fresh', f.now())] }])
  const pending = f.service.tick()
  refresh = true
  await pending
  expect(f.sent).toEqual([])
  refresh = false
  await f.service.tick()
  await f.service.tick()
  expect(f.sent.map(item => item.payload.runId)).toEqual(['fresh'])
})

test.each([
  { hostId: 'host-a', sessionId: 'session-a', requestId: 'request-a' },
  { hostId: '电脑 /?#&=+% host', sessionId: '会话 /?#&=+% session', requestId: '审批 /?#&=+% request' },
])('Live Activity URLs keep the current scheme and exact targets across updates and end: %j', async ({ hostId, sessionId, requestId }) => {
  const f = fixture()
  const registration = live({ hostId, sessionId })
  expect(validatePushInput(registration)).toBe(true)
  expect(f.service.register(registration, {}).registered).toBe(true)
  const assertUrls = (delivery: PushDelivery, request?: string) => {
    const value = props(delivery)
    expect(value).toMatchObject({ hostId, sessionId })
    const base = `codemobile:///chat/${encodeURIComponent(sessionId)}?host=${encodeURIComponent(hostId)}`
    const target = base + (request ? `&requestId=${encodeURIComponent(request)}` : '')
    for (const [key, action] of [['openUrl', undefined], ['allowUrl', 'allow'], ['denyUrl', 'deny']] as const) {
      if (action && !request) {
        expect(value[key]).toBeUndefined()
        continue
      }
      expect(value[key]).toBe(target + (action ? `&notificationAction=${action}` : ''))
      const url = new URL(value[key] as string)
      expect(url.protocol).toBe('codemobile:')
      expect(url.host).toBe('')
      expect(url.pathname).toBe(`/chat/${encodeURIComponent(sessionId)}`)
      expect(decodeURIComponent(url.pathname.slice('/chat/'.length))).toBe(sessionId)
      expect([...url.searchParams]).toEqual([
        ['host', hostId],
        ...(request ? [['requestId', request] as [string, string]] : []),
        ...(action ? [['notificationAction', action] as [string, string]] : []),
      ])
      expect(url.hash).toBe('')
    }
  }
  f.state([{ id: sessionId, activityState: 'waiting', requestId, toolName: 'Bash' }])
  await f.service.tick()
  assertUrls(f.sent[0]!, requestId)
  const nextRequest = `${requestId} next`
  f.state([{ id: sessionId, activityState: 'waiting', requestId: nextRequest, toolName: 'Bash' }])
  await f.service.tick()
  assertUrls(f.sent[1]!, nextRequest)
  f.state([{ id: sessionId, activityState: 'running' }])
  await f.service.tick()
  assertUrls(f.sent[2]!)
  f.state([{ ...completed(), id: sessionId }])
  await f.service.tick()
  assertUrls(f.sent[3]!)
  expect(f.sent.map(row => (row.payload.aps as Record<string, unknown>).event)).toEqual(['update', 'update', 'update', 'end'])
  expect(JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')).registrations).toEqual([])
})

test('delivery validation is strict and optional', () => {
  expect(validatePushInput(input())).toBe(true)
  expect(validatePushInput(input({ delivery: {} }))).toBe(true)
  expect(validatePushInput(input({ delivery: { channels: 'split', timeSensitive: true, liveActivity: 'decisions', showCommand: false } }))).toBe(true)
  for (const delivery of [{ channels: 'merged' }, { timeSensitive: 'yes' }, { liveActivity: 'all' }, { showCommand: 0 }, { extra: true }, [], 'split', null]) {
    expect(validatePushInput({ ...input(), delivery })).toBe(false)
  }
})

test('old registration store without delivery migration loads unchanged and behaves as before', async () => {
  const f = fixture()
  f.service.register(input(), {}); f.service.register(android({ token: 'e'.repeat(64), hostId: 'other' }), { remoteDeviceId: 'device-a' })
  const file = path.join(f.directory, 'mobile-push.json')
  const oldFixture = JSON.parse(readFileSync(file, 'utf8'))
  expect(oldFixture.registrations.every((row: Record<string, unknown>) => !('delivery' in row))).toBe(true)
  expect(migrateMobilePushStore(oldFixture)).toEqual(oldFixture)
  const next = new MobilePushService({ directory: f.directory, transport: f.transport, activities: async () => [{ id: 's', activityState: 'waiting', requestId: 'q', toolName: 'AskUserQuestion' }], summary: async () => null, now: () => Date.parse('2026-10-24T04:00:01Z') })
  next.start(() => true)
  await next.tick(); await next.stop()
  const ios = f.sent.find(row => row.platform === 'ios')!, droid = f.sent.find(row => row.platform === 'android')!
  expect(ios.payload.aps).toEqual({ alert: { title: 'EchoFlow AgentMates 会话', body: '需要你做决定' }, sound: 'default', category: 'agentmatesDecision' })
  expect(channelOf(droid)).toBe('cc-haha')
})

test('delivery preferences persist with the registration, survive reload, and are cleared by an old-style re-registration', () => {
  const f = fixture()
  const delivery = { channels: 'split', timeSensitive: true, liveActivity: 'decisions', showCommand: false } as const
  const registered = f.service.register(input({ delivery }), {})
  const file = path.join(f.directory, 'mobile-push.json')
  expect(JSON.parse(readFileSync(file, 'utf8')).registrations[0].delivery).toEqual(delivery)
  const next = new MobilePushService({ directory: f.directory, now: f.now, transport: f.transport, activities: () => [], summary: async () => null })
  expect(migrateMobilePushStore(JSON.parse(readFileSync(file, 'utf8'))).registrations[0]!.delivery).toEqual(delivery)
  expect(next.register(input({ delivery: { timeSensitive: false } }), {}).id).toBe(registered.id)
  expect(JSON.parse(readFileSync(file, 'utf8')).registrations[0].delivery).toEqual({ timeSensitive: false })
  expect(next.register(input(), {}).id).toBe(registered.id)
  expect('delivery' in JSON.parse(readFileSync(file, 'utf8')).registrations[0]).toBe(false)
  void next.stop()
})

test('Android split channels route decisions, completions and errors; default uses current default channel', async () => {
  for (const split of [true, false]) {
    const f = fixture()
    f.service.register(android(split ? { delivery: { channels: 'split' } } : {}), {})
    f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
    f.state([{ id: 's', activityState: 'waiting', requestId: 'q', toolName: 'AskUserQuestion' }]); await f.service.tick()
    f.state([{ id: 's', activityState: 'running', stalled: true }]); await f.service.tick()
    f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
    f.state([completed()]); await f.service.tick()
    expect(f.sent.map(row => (row.payload.data as { eventType: string }).eventType)).toEqual(['decision', 'error', 'completed'])
    expect(f.sent.map(channelOf)).toEqual(split ? ['agentmates-decisions', 'agentmates-errors', 'agentmates-completed'] : ['cc-haha', 'cc-haha', 'cc-haha'])
  }
  const failed = fixture()
  failed.service.register(android({ delivery: { channels: 'split' } }), {})
  failed.state([{ id: 's', activityState: 'running' }]); await failed.service.tick()
  failed.state([{ id: 's', activityState: 'failed' }]); await failed.service.tick()
  expect(channelOf(failed.sent[0]!)).toBe('agentmates-errors')
})

test('iOS time-sensitive interruption applies only to decision pushes', async () => {
  const f = fixture()
  f.service.register(input({ delivery: { timeSensitive: true } }), {})
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q2', toolName: 'AskUserQuestion' }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'running', stalled: true }]); await f.service.tick()
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  f.state([completed()]); await f.service.tick()
  expect(f.sent.map(row => (row.payload.aps as Record<string, unknown>)['interruption-level'])).toEqual(['time-sensitive', 'time-sensitive', undefined, undefined])
  const off = fixture()
  off.service.register(input({ delivery: { timeSensitive: false } }), {})
  off.state([{ id: 's', activityState: 'running' }]); await off.service.tick()
  off.state([{ id: 's', activityState: 'waiting', requestId: 'q1', toolName: 'Bash' }]); await off.service.tick()
  expect('interruption-level' in (off.sent[0]!.payload.aps as object)).toBe(false)
})

test('Live Activity decisions mode ends a running-only activity instead of updating it', async () => {
  const f = fixture()
  f.service.register(live({ delivery: { liveActivity: 'decisions' } }), {})
  f.state([{ id: 's', activityState: 'waiting', requestId: 'q', toolName: 'Bash', preview: 'rm -rf build' }]); await f.service.tick()
  expect(f.sent[0]!.payload.aps).toMatchObject({ event: 'update' })
  f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
  expect(f.sent).toHaveLength(2)
  expect(f.sent[1]!.payload.aps).toMatchObject({ event: 'end' })
  expect(JSON.parse(readFileSync(path.join(f.directory, 'mobile-push.json'), 'utf8')).registrations).toEqual([])
  const running = fixture()
  running.service.register(live({ delivery: { liveActivity: 'decisions' } }), {})
  running.state([{ id: 's', activityState: 'running' }]); await running.service.tick()
  expect(running.sent.map(row => (row.payload.aps as Record<string, unknown>).event)).toEqual(['end'])
  const normal = fixture()
  normal.service.register(live({ delivery: { liveActivity: 'running' } }), {})
  normal.state([{ id: 's', activityState: 'running' }]); await normal.service.tick()
  expect(normal.sent.map(row => (row.payload.aps as Record<string, unknown>).event)).toEqual(['update'])
})

test('Live Activity showCommand=false hides the raw command and preview', async () => {
  for (const hidden of [true, false]) {
    const f = fixture()
    f.service.register(live(hidden ? { delivery: { showCommand: false } } : {}), {})
    f.state([{ id: 's', activityState: 'running', preview: 'secret-run-preview' }]); await f.service.tick()
    f.state([{ id: 's', activityState: 'waiting', requestId: 'q', toolName: 'Bash', preview: 'curl http://secret.example' }]); await f.service.tick()
    f.state([{ id: 's', activityState: 'waiting', requestId: 'p', toolName: 'Edit', preview: 'secret/path.ts' }]); await f.service.tick()
    const details = f.sent.map(row => props(row).detail)
    expect(details).toEqual(hidden ? ['', '打开 App 查看命令', '需要你做决定'] : ['secret-run-preview', 'curl http://secret.example', 'secret/path.ts'])
    expect(JSON.stringify(f.sent.map(row => row.payload)).includes('secret')).toBe(!hidden)
  }
})

test('showCommand=false also hides the raw Bash command in the regular notification body', async () => {
  for (const hidden of [true, false]) {
    for (const make of [input, android]) {
      const f = fixture()
      f.service.register(make(hidden ? { delivery: { showCommand: false } } : {}), {})
      f.state([{ id: 's', activityState: 'running' }]); await f.service.tick()
      f.state([{ id: 's', activityState: 'waiting', requestId: 'q', toolName: 'Bash', preview: 'curl http://secret.example' }]); await f.service.tick()
      const payload = f.sent[0]!.payload
      const body = (payload.aps ? (payload.aps as { alert: { body: string } }).alert : (payload.notification as { body: string })).body
      expect(body).toBe(hidden ? '打开 App 查看命令' : 'curl http://secret.example')
      expect(JSON.stringify(payload).includes('secret')).toBe(!hidden)
    }
  }
})

test('explicit push test bypasses preferences and quiet hours, honours ownership and channels, and leaks no credentials', async () => {
  const f = fixture()
  const quiet = { quietHours: { enabled: true, start: '00:00', end: '23:59' }, preferences: { decisions: false, completed: false, errors: false } }
  f.service.register(input({ ...quiet, delivery: { channels: 'split', timeSensitive: true } }), { remoteDeviceId: 'device-a' })
  f.service.register(android({ ...quiet, hostId: 'host-b', delivery: { channels: 'split' } }), { remoteDeviceId: 'device-a' })
  f.service.register(input({ token: 'c'.repeat(64) }), { remoteDeviceId: 'device-b' })
  expect(await f.service.sendTest(input().token, undefined, { remoteDeviceId: 'device-b' })).toEqual({ status: 'noRegistration' })
  expect(await f.service.sendTest(input().token, 'wrong-host', { remoteDeviceId: 'device-a' })).toEqual({ status: 'noRegistration' })
  expect(await f.service.sendTest(input().token, undefined, {})).toEqual({ status: 'noRegistration' })
  expect(f.sent).toHaveLength(0)
  expect(await f.service.sendTest(input().token, 'local-phone-host-a', { remoteDeviceId: 'device-a' })).toEqual({ status: 'sent' })
  expect(f.sent[0]!.payload).toEqual({ aps: { alert: { title: '测试通知 · EchoFlow AgentMates', body: '电脑推送正常：这条是电脑发给你手机的。' }, sound: 'default', category: 'agentmatesResult' }, hostId: 'local-phone-host-a', eventType: 'test' })
  expect(await f.service.sendTest(androidToken, undefined, { remoteDeviceId: 'device-a' })).toEqual({ status: 'sent' })
  expect(f.sent[1]!.payload).toMatchObject({ notification: { title: '测试通知 · EchoFlow AgentMates' }, android: { notification: { channel_id: 'agentmates-decisions' } } })
  const lan = fixture()
  lan.service.register(input(), {})
  expect(await lan.service.sendTest(input().token, undefined, {})).toEqual({ status: 'sent' })
})

test('explicit push test reports notConfigured and failures without credentials', async () => {
  const off = fixture(false)
  expect(await off.service.sendTest(input().token, undefined, {})).toEqual({ status: 'notConfigured' })
  const f = fixture()
  f.service.register(input(), {})
  let configured = false
  const broken = new MobilePushService({ directory: f.directory, now: f.now, transport: { configured: () => configured, send: async () => { throw new Error(`APNs rejected ${input().token} bearer secret-jwt`) } }, activities: () => [], summary: async () => null })
  expect(await broken.sendTest(input().token, undefined, {})).toEqual({ status: 'notConfigured' })
  configured = true
  const result = await broken.sendTest(input().token, undefined, {})
  expect(result.status).toBe('failed')
  expect(JSON.stringify(result)).not.toContain(input().token)
  expect(JSON.stringify(result)).not.toContain('secret-jwt')
  const invalid = new MobilePushService({ directory: f.directory, now: f.now, transport: { configured: () => true, send: async () => 'invalidToken' }, activities: () => [], summary: async () => null })
  expect((await invalid.sendTest(input().token, undefined, {})).status).toBe('failed')
  expect(await invalid.sendTest(input().token, undefined, {})).toEqual({ status: 'noRegistration' })
  void broken.stop(); void invalid.stop()
})
