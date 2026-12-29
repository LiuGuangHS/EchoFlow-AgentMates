import { expect, test } from 'bun:test'
import { QrSessions } from '../qr-sessions.js'

type Session = { expiresAt: number; code: string }

function registry() {
  return new QrSessions<Session, string, { status: string }>(
    { status: 'not_started' },
    session => ({ status: session.code }),
  )
}

function issue(code: string) {
  return { session: { code, expiresAt: Date.now() + 60_000 }, result: code }
}

test('shares one pending request and the ready code until a terminal result is consumed', async () => {
  const sessions = registry()
  let starts = 0
  const start = () => sessions.start('same', async () => issue(String(++starts)), session => session.code)
  expect(await Promise.all([start(), start()])).toEqual(['1', '1'])
  expect(await start()).toBe('1')
  expect(starts).toBe(1)
  expect(sessions.pollSync('same', () => undefined)).toEqual({ status: '1' })
  expect(sessions.pollSync('same', () => ({ status: 'done' }))).toEqual({ status: 'done' })
  expect(sessions.current('same')).toBeUndefined()
  expect(sessions.pollSync('same', () => ({ status: 'done' }))).toEqual({ status: 'not_started' })
})

test('a replacement revokes a ready code before start hands it to the caller', async () => {
  const sessions = registry()
  const old = sessions.start('same', async () => issue('old'))
  const shared = sessions.start('same', async () => issue('unexpected'), session => session.code)
  await Promise.resolve()
  const current = sessions.start('same', async () => issue('current'))
  expect(await Promise.allSettled([old, shared])).toMatchObject([
    { status: 'rejected', reason: { name: 'AbortError' } },
    { status: 'rejected', reason: { name: 'AbortError' } },
  ])
  expect(await current).toBe('current')
  expect(await sessions.poll('same', async () => undefined, () => undefined)).toEqual({ status: 'current' })
})
