import { afterEach, expect, it, vi } from 'vitest'
import type { ExpertiseSelection } from '../../../src/shared/expertise'
import { sessionsApi } from './sessions'

afterEach(() => {
  vi.restoreAllMocks()
})

it('sends a versioned selection on create and compares against the last selection when clearing it', async () => {
  const previous: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
  const expertise: ExpertiseSelection = { version: 1, ids: [] }
  const request = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'))
    .mockResolvedValueOnce(Response.json({ sessionId: 'session/1 ?' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ expertise: previous }))
    .mockResolvedValueOnce(Response.json({ expertise }))

  const { sessionId } = await sessionsApi.create({ workDir: '/work', expertise: previous })
  expect(await sessionsApi.getExpertise(sessionId)).toEqual({ expertise: previous })
  expect(await sessionsApi.updateExpertise(sessionId, expertise, previous)).toEqual({ expertise })
  expect(request.mock.calls.map(([url, init]) => [
    init?.method, new URL(String(url)).pathname, typeof init?.body === 'string' ? JSON.parse(init.body) : null,
  ])).toEqual([
    ['POST', '/api/sessions', { workDir: '/work', expertise: previous }],
    ['GET', '/api/sessions/session%2F1%20%3F/expertise', null],
    ['PUT', '/api/sessions/session%2F1%20%3F/expertise', { expertise, previous }],
  ])
})

it('surfaces a stale expertise update without replaying it', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'CONFLICT' }, { status: 409 }))
  await expect(sessionsApi.updateExpertise('session-1', { version: 1, ids: ['writing'] }, { version: 1, ids: [] }))
    .rejects.toMatchObject({ status: 409 })
  const writes = request.mock.calls.filter(([url]) => String(url).endsWith('/api/sessions/session-1/expertise'))
  expect(writes.map(([, init]) => init?.method)).toEqual(['PUT'])
})

it('keeps the legacy create payload and preserves unknown fields in mixed message history', async () => {
  const legacy = { id: 'old', type: 'user', timestamp: '2026-12-01T00:00:00Z', content: 'first' }
  const messages = [
    legacy,
    { ...legacy, id: 'new', expertise: { version: 1, ids: ['coding'] }, futureField: { enabled: true } },
  ]
  const request = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'))
    .mockResolvedValueOnce(Response.json({ sessionId: 'session-1' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ messages }))

  const { sessionId } = await sessionsApi.create('/work')
  expect(request.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ workDir: '/work' }))
  const history = await sessionsApi.getFullHistory(sessionId)
  expect(history.messages).toStrictEqual(messages)
  expect(history.messages[1]?.expertise?.ids).toEqual(['coding'])
})
