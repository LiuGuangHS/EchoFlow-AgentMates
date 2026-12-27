import { expect, test } from 'bun:test'
import { observeChannel, reportChannelState } from '../channel-state.js'

test('adapter connection notifications stop after release and ignore a stale disposer', () => {
  const seen: unknown[] = []
  const stale = observeChannel(() => { throw new Error('previous observer') })
  const release = observeChannel(status => seen.push(status))
  try {
    stale()
    reportChannelState('connecting')
    const status = { state: 'online' as const, receivedAt: 123 }
    reportChannelState('online', status)
    status.receivedAt = 456
  } finally {
    release()
  }
  reportChannelState('offline')
  expect(seen).toEqual([{ state: 'connecting' }, { state: 'online', receivedAt: 123 }])
})
