import '../../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as state from '../bootstrap/state.js'
import { ClockContext, createClock } from '../ink/components/ClockContext.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import { cellAtIndex } from '../ink/screen.js'
import { DevBar } from './DevBar.js'

test('the external bar neither reads slow operations nor subscribes to the clock', async () => {
  const clock = createClock(16)
  using subscribe = spyOn(clock, 'subscribe')
  using read = spyOn(state, 'getSlowOperations')
  const { NODE_ENV, USER_TYPE } = process.env
  try {
    process.env.NODE_ENV = 'development'
    process.env.USER_TYPE = 'ant'
    await using terminal = renderTestTerminal(
      <ClockContext.Provider value={clock}><DevBar /></ClockContext.Provider>,
    )
    await setImmediate()
    expect(read).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  } finally {
    if (NODE_ENV === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = NODE_ENV
    if (USER_TYPE === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = USER_TYPE
  }
})

test('development bar samples on the shared clock at 500 ms without keeping it alive', async () => {
  const clock = createClock(16)
  using now = spyOn(clock, 'now').mockReturnValue(0)
  using subscribe = spyOn(clock, 'subscribe')
  using read = spyOn(state, 'getSlowOperations').mockReturnValue([])
  await using terminal = renderTestTerminal(
    <ClockContext.Provider value={clock}><DevBar developmentBuild /></ClockContext.Provider>,
  )
  await setImmediate()
  expect(subscribe).toHaveBeenCalledTimes(1)
  const [tick, keepAlive] = subscribe.mock.calls[0]
  expect(keepAlive).toBe(false)
  now.mockReturnValue(499)
  tick()
  expect(read).toHaveBeenCalledTimes(1)
  now.mockReturnValue(500)
  tick()
  expect(read).toHaveBeenCalledTimes(2)
})

test('internal bar shows only the latest three rounded timings on one line', () => {
  using read = spyOn(state, 'getSlowOperations').mockReturnValue([])
  expect(renderToScreen(<DevBar internalBuild />, 100).height).toBe(0)
  read.mockReturnValue(['old', 'read', 'parse', 'write'].map((operation, i) => ({
    operation, durationMs: i + 0.6, timestamp: i,
  })))
  const { height, screen } = renderToScreen(<DevBar internalBuild />, 100)
  expect(height).toBe(1)
  const text = Array.from({ length: screen.width }, (_, i) => cellAtIndex(screen, i).char).join('')
  expect(text.trim()).toBe('[ANT-ONLY] slow sync: read (2ms) · parse (3ms) · write (4ms)')
})
