import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import {
  getTerminalFocusState,
  resetTerminalFocusState,
  setTerminalFocused,
} from '../ink/terminal-focus-state.js'
import { oscColor, TerminalQuerier } from '../ink/terminal-querier.js'
import { osc } from '../ink/termio/osc.js'
import {
  getSystemThemeName,
  setCachedSystemTheme,
  type SystemTheme,
} from './systemTheme.js'

const query = osc(11, '?') + '\x1b[c'
const da1 = '\x1b[?1;2c'
const light = '\x1b]11;rgb:ffff/ffff/ffff\x07'
const dark = '\x1b]11;#000000\x1b\\'
const originalTheme = getSystemThemeName()
const originalFocus = getTerminalFocusState()
let output: PassThrough
let querier: TerminalQuerier

beforeEach(() => {
  output = new PassThrough()
  output.setEncoding('utf8')
  querier = new TerminalQuerier(output)
  setCachedSystemTheme('dark')
  resetTerminalFocusState()
})

afterEach(() => {
  output.destroy()
  setCachedSystemTheme(originalTheme)
  if (originalFocus === 'unknown') resetTerminalFocusState()
  else setTerminalFocused(originalFocus === 'focused')
})

async function watch() {
  const { watchSystemTheme } = await import('./systemThemeWatcher.js')
  const changes: SystemTheme[] = []
  const stop = watchSystemTheme(querier, theme => {
    expect(getSystemThemeName()).toBe(theme)
    changes.push(theme)
  })
  return { changes, stop, [Symbol.dispose]: stop }
}

async function receive(bytes: string) {
  const [items] = parseMultipleKeypresses(INITIAL_STATE, bytes)
  for (const item of items) {
    if (item.kind === 'response') querier.onResponse(item.response)
  }
  await setImmediate()
}

function refocus() {
  setTerminalFocused(false)
  setTerminalFocused(true)
}

test('queries OSC 11 immediately and reports only changes on refocus', async () => {
  using watcher = await watch()
  expect(output.read()).toBe(query)
  await receive(light)
  expect(watcher.changes).toEqual([])
  await receive(da1)
  expect(watcher.changes).toEqual(['light'])

  setTerminalFocused(false)
  expect(output.read()).toBeNull()
  setTerminalFocused(true)
  expect(output.read()).toBe(query)
  await receive('\x1b]11;#eeeeee\x07' + da1)
  expect(watcher.changes).toEqual(['light'])
  refocus()
  expect(output.read()).toBe(query)
  await receive(dark + da1)
  expect(watcher.changes).toEqual(['light', 'dark'])

  watcher.stop()
  refocus()
  expect(output.read()).toBeNull()
})

test('preserves the seed for unchanged, unsupported, unrelated and invalid replies', async () => {
  using watcher = await watch()
  for (const reply of [dark, '', '\x1b]10;#ffffff\x07', '\x1b]11;invalid\x07']) {
    expect(output.read()).toBe(query)
    await receive(reply + da1)
    expect(getSystemThemeName()).toBe('dark')
    expect(watcher.changes).toEqual([])
    refocus()
  }
  await receive(light + da1)
  expect(watcher.changes).toEqual(['light'])
})

test('handles a failed OSC write and recovers on the next focus', async () => {
  using write = spyOn(output, 'write').mockImplementationOnce(() => {
    throw new Error('write failed')
  })
  using watcher = await watch()
  expect(output.read()).toBe('\x1b[c')
  await receive(da1)
  expect(watcher.changes).toEqual([])
  expect(getSystemThemeName()).toBe('dark')
  refocus()
  expect(output.read()).toBe(query)
  await receive(light + da1)
  expect(watcher.changes).toEqual(['light'])
})

test('stops adding queries if the DA1 barrier cannot be written', async () => {
  using write = spyOn(output, 'write').mockImplementation(() => {
    throw new Error('output closed')
  })
  using watcher = await watch()
  await setImmediate()
  refocus()
  expect(write).toHaveBeenCalledTimes(2)
  expect(watcher.changes).toEqual([])
  expect(getSystemThemeName()).toBe('dark')
})

test('coalesces focus events while waiting for the terminal', async () => {
  using watcher = await watch()
  refocus()
  refocus()
  expect(output.read()).toBe(query)
  await receive(dark + da1)
  expect(output.read()).toBe(query)
  await receive(light + da1)
  expect(output.read()).toBeNull()
  expect(watcher.changes).toEqual(['light'])
})

test('cleanup cancels pending notifications and leaves other query batches intact', async () => {
  using watcher = await watch()
  expect(output.read()).toBe(query)
  refocus()
  watcher.stop()
  watcher.stop()
  const foreground = Promise.all([querier.send(oscColor(10)), querier.flush()])
  expect(output.read()).toBe(osc(10, '?') + '\x1b[c')
  await receive(light + da1)
  await receive('\x1b]10;#abcdef\x07' + da1)
  const [reply] = await foreground
  expect(reply?.data).toBe('#abcdef')
  refocus()
  expect(output.read()).toBeNull()
  expect(getSystemThemeName()).toBe('dark')
  expect(watcher.changes).toEqual([])
})
