import { expect, test } from 'bun:test'

import { normalizeNetworkSettings } from './networkSettings.js'

test('reads partial network blocks without coercing malformed legacy timeout values', () => {
  for (const aiRequestTimeoutMs of [undefined, null, '60000', NaN, Infinity, -Infinity]) {
    expect(normalizeNetworkSettings({ aiRequestTimeoutMs, proxy: { mode: 'direct', url: 'stale' } })).toEqual({
      aiRequestTimeoutMs: 1_800_000,
      proxy: { mode: 'direct', url: '' },
    })
  }
})

test('preserves millisecond precision and trims only active manual proxy URLs', () => {
  const url = 'https://fixture:fake@proxy.invalid:8443'
  const settings = normalizeNetworkSettings({ aiRequestTimeoutMs: 60_500.9, proxy: { mode: 'manual', url: ` ${url} ` } })
  expect(settings).toEqual({ aiRequestTimeoutMs: 60_501, proxy: { mode: 'manual', url } })
  expect(normalizeNetworkSettings({ proxy: { mode: 'manual', url: 1 } }).proxy).toEqual({ mode: 'manual', url: '' })
  expect(normalizeNetworkSettings({ proxy: { mode: 'system', url } }).proxy).toEqual({ mode: 'system', url: '' })
})
