import '../../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as memory from '../hooks/useMemoryUsage.js'
import { Text } from '../ink.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import { cellAtIndex } from '../ink/screen.js'
import { MemoryUsageIndicator } from './MemoryUsageIndicator.js'

test('external notifications ignore runtime user type and never mount the memory poller', async () => {
  using sample = spyOn(memory, 'useMemoryUsage')
  using intervals = spyOn(globalThis, 'setInterval')
  const previous = process.env.USER_TYPE
  try {
    process.env.USER_TYPE = 'ant'
    await using terminal = renderTestTerminal(<MemoryUsageIndicator />)
    await setImmediate()
    expect(sample).not.toHaveBeenCalled()
    expect(intervals.mock.calls.some(([, ms]) => ms === 10_000)).toBe(false)
  } finally {
    if (previous === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = previous
  }
})

test('internal indicator owns one ten-second timer and releases it on unmount', async () => {
  using intervals = spyOn(globalThis, 'setInterval')
  using cleared = spyOn(globalThis, 'clearInterval')
  {
    await using terminal = renderTestTerminal(<MemoryUsageIndicator internalBuild />)
    await setImmediate()
    expect(intervals.mock.calls.filter(([, ms]) => ms === 10_000)).toHaveLength(1)
  }
  const index = intervals.mock.calls.findIndex(([, ms]) => ms === 10_000)
  const handle = intervals.mock.results[index].value
  expect(cleared.mock.calls.filter(([timer]) => timer === handle)).toHaveLength(1)
})

function cells(node: React.ReactElement) {
  const { height, screen } = renderToScreen(node, 80)
  return Array.from({ length: height * screen.width }, (_, i) => cellAtIndex(screen, i))
}

test('only high and critical samples show the formatted heap size and manual command', () => {
  using sample = spyOn(memory, 'useMemoryUsage').mockReturnValue(null)
  const indicator = <MemoryUsageIndicator internalBuild />
  expect(cells(indicator)).toEqual([])
  sample.mockReturnValue({ status: 'normal', heapUsed: 1024 })
  expect(cells(indicator)).toEqual([])
  sample.mockReturnValue({ status: 'high', heapUsed: 1.5 * 1024 ** 3 })
  expect(cells(indicator)).toEqual(cells(<Text color="warning">High memory usage (1.5GB) · /heapdump</Text>))
  sample.mockReturnValue({ status: 'critical', heapUsed: 3 * 1024 ** 3 })
  expect(cells(indicator)).toEqual(cells(<Text color="error">High memory usage (3GB) · /heapdump</Text>))
})

test('the hidden manual heapdump command stays available without the indicator', async () => {
  const previous = process.env.ANTHROPIC_API_KEY
  try {
    process.env.ANTHROPIC_API_KEY = 'test-key'
    const { builtInCommandNames } = await import('../commands.js')
    const { default: heapdump } = await import('../commands/heapdump/index.js')
    expect(builtInCommandNames().has('heapdump')).toBe(true)
    expect(heapdump.isHidden).toBe(true)
    expect(heapdump.supportsNonInteractive).toBe(true)
    // Exercise the command without taking a snapshot of the test runner.
    const service = await import('../utils/heapDumpService.js')
    using dump = spyOn(service, 'performHeapDump').mockResolvedValue({
      success: true, heapPath: 'fixture.heapsnapshot', diagPath: 'fixture-diagnostics.json',
    })
    const command = await heapdump.load()
    expect(dump).not.toHaveBeenCalled()
    expect(await command.call()).toEqual({
      type: 'text', value: 'fixture.heapsnapshot\nfixture-diagnostics.json',
    })
    expect(dump).toHaveBeenCalledTimes(1)
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previous
  }
})
