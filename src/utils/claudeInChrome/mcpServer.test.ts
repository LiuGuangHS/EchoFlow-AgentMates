import { expect, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import * as flags from '../../services/analytics/growthbook.js'
import * as analytics from '../../services/analytics/index.js'
import * as debug from '../debug.js'
import * as sockets from './common.js'
import { createChromeContext } from './mcpServer.js'

test('Chrome context preserves variadic logger arguments, levels and event filtering', () => {
  using flag = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockImplementation((_, fallback) => fallback)
  using socket = spyOn(sockets, 'getSecureSocketPath').mockReturnValue(join(tmpdir(), 'offline.sock'))
  using log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  using event = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const { logger, trackEvent } = createChromeContext({ CLAUDE_CHROME_PERMISSION_MODE: 'ask' })
  log.mockClear()

  const detail = { count: 2 }
  const failure = new Error('fixture error')
  logger.silly()
  logger.debug(detail)
  logger.info('connected %s', 'fixture')
  logger.warn(null, 3)
  logger.error(failure)
  expect(log.mock.calls).toEqual([
    ['', { level: 'debug' }],
    [format(detail), { level: 'debug' }],
    ['connected fixture', { level: 'info' }],
    ['null 3', { level: 'warn' }],
    [format(failure), { level: 'error' }],
  ])

  trackEvent('fixture', { status: 'offline', error_message: 'private text', count: 2, retry: false })
  deepStrictEqual(event.mock.calls, [
    ['fixture', { bridge_status: 'offline', count: 2, retry: false }],
  ])
})
