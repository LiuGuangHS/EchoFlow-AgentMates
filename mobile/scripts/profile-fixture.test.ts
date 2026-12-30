import { expect, setSystemTime, test } from 'bun:test'
import { loadProfileOverview } from '../src/core/profile'
import { profileModel } from '../src/ui/profile/profileModel'
import { ApiClient } from '../src/core/client'
import { phoneId } from '../src/core/localRuntime'
import type { HistoryPage } from '../src/core/types'
import { FIXTURE_TOKEN, startFixtureServer } from './fixture-server'
import type { profileFixture } from './profile-fixture'

test('personal page loads the selected computer profile and consistent usage through HTTP', async () => {
  const fixture = startFixtureServer({ port: 0, quiet: true, hostName: 'Profile fixture' })
  try {
    const client = new ApiClient({ id: 'fixture', name: 'Profile fixture', url: `http://127.0.0.1:${fixture.server.port}`, auth: 'lan' }, FIXTURE_TOKEN)
    const overview = await loadProfileOverview(client)
    expect(overview.profile?.subtitle).toBe('Profile fixture 的使用记录')
    expect(overview.statsError).toBe('')
    const model = profileModel(overview.stats!)
    expect(model.total).toBe(model.modelTotal)
    expect(model.total).toBeGreaterThan(model.recentTotal)
    expect(model.cacheRate).toBe('95%')
    expect(overview.stats?.activeDays).toBe(75)
    expect(overview.stats?.dailyModelTokens).toHaveLength(90)
    expect(overview.stats?.totalSessions).toBe(246)
    const denied = await fetch(`${client.host.url}/api/desktop-ui/preferences/profile`)
    expect(denied.status).toBe(401)
  } finally {
    await fixture.close()
  }
})

const path = '/api/activity-stats'
const now = new Date('2026-01-01T00:30:00.000Z')
type Activity = Omit<ReturnType<typeof profileFixture>, 'profile'>

test('paired activity uses one UTC calendar and the same Claude usage for every range', async () => {
  const fixture = startFixtureServer({ port: 0, quiet: true })
  try {
    setSystemTime(now)
    const url = `http://127.0.0.1:${fixture.server.port}`
    const client = new ApiClient({ id: 'desk', name: 'Desk', url, auth: 'lan' }, FIXTURE_TOKEN)
    const full = await client.get<Activity>(path)
    expect(full).toMatchObject({ source: 'all', range: 'all', generatedAt: now.toISOString() })
    expect(full).not.toHaveProperty('profile')
    expect(full.stats).toMatchObject({ totalSessions: 246, totalMessages: 4200, totalDays: 90, activeDays: 75 })
    expect(profileModel(full.stats, now).total).toBe(14_550_000_000)
    for (const [range, days, activeDays, first] of [
      ['7d', 7, 6, '2025-12-26'],
      ['30d', 30, 25, '2025-12-03'],
      ['all', 90, 75, '2025-10-04'],
    ] as const) {
      const base = path + '/' + range
      const all = await client.get<Activity>(base + '?source=all')
      expect(await client.get(range === 'all' ? path : base)).toEqual(all)
      expect(all).toMatchObject({ range, source: 'all', generatedAt: now.toISOString() })
      const { stats } = all
      expect(stats).toMatchObject({ totalDays: days, activeDays, firstSessionDate: first, lastSessionDate: '2026-01-01' })
      expect(stats.dailyModelTokens).toEqual(full.stats.dailyModelTokens.slice(-days))
      expect(stats.dailyActivity).toEqual(full.stats.dailyActivity.slice(-days))
      expect(stats.totalSessions).toBe(stats.dailyActivity.reduce((sum, day) => sum + day.sessionCount, 0))
      expect(stats.totalMessages).toBe(stats.dailyActivity.reduce((sum, day) => sum + day.messageCount, 0))
      const model = profileModel(stats, now)
      expect(model.total).toBe(model.modelTotal)
      expect(model.cacheRate).toBe('95%')
      expect(await client.get(base + '?source=claude')).toEqual({ ...all, source: 'claude' })
      const native = await client.get<Activity>(base + '?source=antigravity')
      expect(native).toMatchObject({
        range, source: 'antigravity',
        stats: {
          totalSessions: 0, totalMessages: 0, totalDays: 0, activeDays: 0,
          longestSession: null, firstSessionDate: null, lastSessionDate: null,
          streaks: { currentStreak: 0, longestStreak: 0 },
          dailyActivity: [], dailyModelTokens: [], modelUsage: {},
        },
      })
      if (range === 'all') {
        expect(await client.get(path + '?source=antigravity')).toEqual(native)
        expect(await client.get(path + '?source=claude')).toEqual({ ...all, source: 'claude' })
      }
    }
  } finally {
    setSystemTime()
    await fixture.close()
  }
})

test('activity validates method, range and source and keeps rolling usage local', async () => {
  const fixture = startFixtureServer({ port: 0, quiet: true })
  try {
    const url = `http://127.0.0.1:${fixture.server.port}`
    const client = new ApiClient({ id: 'desk', name: 'Desk', url, auth: 'lan' }, FIXTURE_TOKEN)
    for (const suffix of ['', '/7d', '/rolling']) {
      expect((await fetch(url + path + suffix)).status).toBe(401)
      await expect(client.post(path + suffix)).rejects.toMatchObject({ status: 405, code: 'METHOD_NOT_ALLOWED' })
      await expect(client.get(path + suffix + '?source=other')).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' })
    }
    await expect(client.get(path + '/90d')).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' })
    await expect(client.get(path + '?source=')).rejects.toMatchObject({ status: 400, code: 'BAD_REQUEST' })
    for (const query of ['', '?source=all', '?source=claude', '?source=antigravity']) {
      await expect(client.get(path + '/rolling' + query)).rejects.toMatchObject({ status: 403 })
    }
  } finally {
    await fixture.close()
  }
})

test('the local five-hour window counts only completed fixture replies, even across UTC midnight', async () => {
  const localInstanceId = 'phone-fixture'
  const fixture = startFixtureServer({ port: 0, quiet: true, localInstanceId })
  const rolling = path + '/rolling'
  let socket: WebSocket | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const url = `http://127.0.0.1:${fixture.server.port}`
    const client = new ApiClient({ id: phoneId, name: 'Phone', url, auth: 'lan' }, fixture.credential, { localInstanceId })
    await client.verify()
    expect(await (await fetch(url + '/health')).json()).not.toHaveProperty('token')
    const paired = new ApiClient({ id: 'desk', name: 'Desk', url, auth: 'lan' }, FIXTURE_TOKEN)
    await expect(paired.get(rolling)).rejects.toMatchObject({ status: 401 })
    await expect(client.get('/api/desktop-ui/preferences/profile')).rejects.toMatchObject({ status: 404 })
    const empty = { windowHours: 5, totalTokens: 0, turnCount: 0, sessionCount: 0, byModel: {} }
    expect(await client.get(rolling)).toMatchObject({ ...empty, source: 'all' })
    const replyAt = new Date('2025-12-31T23:00:00.000Z')
    setSystemTime(replyAt)
    const ws = new WebSocket(`ws://127.0.0.1:${fixture.server.port}/ws/fixture-chat?token=${fixture.credential}`)
    socket = ws
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Missing fixture reply')), 5000)
      ws.onopen = () => ws.send(JSON.stringify({ type: 'user_message', content: 'Hello' }))
      ws.onerror = () => reject(new Error('Fixture socket failed'))
      ws.onmessage = event => {
        if (JSON.parse(String(event.data)).type === 'message_complete') resolve()
      }
    })
    setSystemTime(now)
    const session = '/api/sessions/fixture-chat'
    const { messages } = await client.get<HistoryPage>(session + '/messages')
    await client.post(session + '/branch', { targetMessageId: messages.at(-1)!.id })
    const usage = {
      windowHours: 5, generatedAt: now.toISOString(), totalTokens: 192, inputTokens: 128,
      outputTokens: 64, cacheReadTokens: 0, cacheCreationTokens: 0, turnCount: 1,
      sessionCount: 1, byModel: { 'fixture-sonnet': 192 },
    }
    expect(await client.get(rolling + '?source=all')).toEqual({ ...usage, source: 'all' })
    expect(await client.get(rolling + '?source=claude')).toEqual({ ...usage, source: 'claude' })
    expect(await client.get(rolling + '?source=antigravity')).toMatchObject({ ...empty, source: 'antigravity' })
    setSystemTime(new Date(replyAt.getTime() - 1))
    expect(await client.get(rolling)).toMatchObject(empty)
    setSystemTime(new Date(replyAt.getTime() + 5 * 3600_000))
    expect(await client.get(rolling)).toMatchObject(empty)
    setSystemTime(now)
    await client.post(session + '/rewind', {
      mode: 'conversation', targetUserMessageId: messages.findLast(message => message.type === 'user')!.id,
    })
    expect(await client.get(rolling)).toMatchObject(empty)
  } finally {
    clearTimeout(timeout)
    socket?.close()
    setSystemTime()
    await fixture.close()
  }
})
