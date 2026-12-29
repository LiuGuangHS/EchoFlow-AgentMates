import { expect, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { sequential } from '../sequential.js'
import { withResolvers } from '../withResolvers.js'

test('queued calls retain their request context and receiver across a rejected predecessor', async () => {
  const requests = new AsyncLocalStorage<string>()
  const first = withResolvers<void>()
  const events: string[] = []
  const write = sequential(async function (this: { receiver: string }, value: number) {
    events.push(`${this.receiver}:${requests.getStore()}`)
    if (value === 1) await first.promise
    if (value === 2) throw new Error('rejected')
    await Promise.resolve()
    return `${requests.getStore()}:${value}`
  })
  const run = (value: number) => requests.run('request-' + value, () =>
    write.call({ receiver: 'receiver-' + value }, value))
  const pending = Promise.allSettled([run(1), run(2), run(3)])
  expect(events).toEqual(['receiver-1:request-1'])
  first.resolve()
  const results = await pending
  expect(events).toEqual(['receiver-1:request-1', 'receiver-2:request-2', 'receiver-3:request-3'])
  expect(results).toMatchObject([
    { status: 'fulfilled', value: 'request-1:1' },
    { status: 'rejected' },
    { status: 'fulfilled', value: 'request-3:3' },
  ])
  expect(await run(4)).toBe('request-4:4')
})
