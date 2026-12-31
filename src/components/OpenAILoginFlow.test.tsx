import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as auth from '../cli/handlers/auth.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import * as clipboard from '../ink/termio/osc.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as analytics from '../services/analytics/index.js'
import * as notifier from '../services/notifier.js'
import { AuthCodeListener } from '../services/oauth/auth-code-listener.js'
import { OpenAIOAuthService } from '../services/openaiAuth/index.js'
import * as storage from '../services/openaiAuth/storage.js'
import type { OpenAIOAuthTokens } from '../services/openaiAuth/types.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as browser from '../utils/browser.js'
import * as config from '../utils/config.js'
import * as log from '../utils/log.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import { OpenAILoginFlow } from './OpenAILoginFlow.js'
import * as spinner from './Spinner.js'

const noop = () => {}
const url = 'https://login.invalid/first'
const tokens: OpenAIOAuthTokens = {
  accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: 1000,
  email: 'fixture@example.invalid',
}

beforeEach(() => {
  vi.useFakeTimers()
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(log, 'logError').mockImplementation(noop)
  spyOn(browser, 'openBrowser').mockResolvedValue(false)
  spyOn(AuthCodeListener.prototype, 'start').mockRejectedValue(new Error('Unexpected listener'))
  spyOn(storage, 'getOpenAIOAuthTokens').mockReturnValue(null)
  spyOn(spinner, 'Spinner').mockReturnValue(null)
})

afterEach(() => {
  try {
    expect(browser.openBrowser).not.toHaveBeenCalled()
    expect(AuthCodeListener.prototype.start).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    mock.restore()
    vi.useRealTimers()
  }
})

function loginIO() {
  const result = Promise.withResolvers<OpenAIOAuthTokens>()
  const start = spyOn(OpenAIOAuthService.prototype, 'startOAuthFlow').mockReturnValue(result.promise)
  const cleanup = spyOn(OpenAIOAuthService.prototype, 'cleanup').mockImplementation(noop)
  const manual = spyOn(OpenAIOAuthService.prototype, 'handleManualAuthCodeInput').mockImplementation(noop)
  const install = spyOn(auth, 'installOpenAIOAuthTokens').mockResolvedValue(null)
  const notify = spyOn(notifier, 'sendNotification').mockResolvedValue(undefined)
  const copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
  const done = mock()
  return { result, start, cleanup, manual, install, notify, copy, done }
}

async function flush() {
  await setImmediate()
  reconciler.flushPassiveEffects()
}

function terminal(onDone: () => void) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 32 })
  let frame = ''
  let updated = Promise.withResolvers<void>()
  stdout.setEncoding('utf8').on('data', (text: string) => {
    const output = Bun.stripANSI(text).trim()
    if (!output) return
    frame = output
    updated.resolve()
    updated = Promise.withResolvers<void>()
  })
  const app = renderSync(
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        <OpenAILoginFlow onDone={onDone} />
      </KeybindingProvider>
    </AppStoreContext.Provider>,
    { stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false },
  )
  reconciler.flushPassiveEffects()
  return {
    leave: () => app.rerender(null),
    frame: () => frame,
    async screen(label: string) {
      while (!frame.includes(label)) {
        await withTimeout(updated.promise, 2000, 'Missing login frame: ' + label)
      }
      return frame
    },
    async press(key: string) {
      stdin.write(key)
      await flush()
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

async function showURL(io: ReturnType<typeof loginIO>, address = url, attempt = 0) {
  await flush()
  const show = io.start.mock.calls[attempt]?.[0]
  if (!show) throw new Error('Missing login URL callback')
  await show(address)
  await flush()
  return show
}

async function advance(ms: number) {
  // Ink can paint a confirmation before React installs its expiry timer.
  reconciler.flushPassiveEffects()
  vi.advanceTimersByTime(ms)
  await flush()
}

test.each(['leave', 'unmount'])('a queued start is discarded on %s before the next tick', async action => {
  const io = loginIO()
  {
    await using view = terminal(io.done)
    if (action === 'leave') {
      view.leave()
      await flush()
    }
  }
  await flush()
  expect(io.cleanup).toHaveBeenCalledTimes(1)
  expect(io.start).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_openai_oauth_flow_start', {})
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['success', 'failure'])('closing ignores a late login %s and URL callback', async result => {
  const io = loginIO()
  let show: Parameters<OpenAIOAuthService['startOAuthFlow']>[0]
  {
    await using view = terminal(io.done)
    show = await showURL(io)
    expect(view.frame()).toContain('Opening browser')
  }
  await show('https://login.invalid/stale')
  if (result === 'success') io.result.resolve(tokens)
  else io.result.reject(new Error('OAuth sign-in was cancelled'))
  await flush()
  expect(io.cleanup).toHaveBeenCalledTimes(1)
  expect(io.install).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  expect(log.logError).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['success', 'failure'])('leaving during token installation ignores its late %s', async result => {
  const io = loginIO()
  const installed = Promise.withResolvers<string | null>()
  io.install.mockReturnValue(installed.promise)
  {
    await using view = terminal(io.done)
    const show = await showURL(io)
    await advance(3000)
    io.result.resolve(tokens)
    await flush()
    expect(io.install.mock.calls).toEqual([[tokens]])
    await show('https://login.invalid/obsolete')
    await flush()
    expect(view.frame()).toContain(url)
    view.leave()
    if (result === 'success') installed.resolve(null)
    else installed.reject(new Error('late installation failure'))
    await flush()
  }
  expect(log.logError).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('the paste hint and copy confirmation expire on their own deadlines and close cleanly', async () => {
  const io = loginIO()
  {
    await using view = terminal(io.done)
    await showURL(io)
    await advance(2999)
    expect(view.frame()).not.toContain(url)
    await advance(1)
    expect(view.frame()).toContain(url)
    await view.press('c')
    expect(io.copy.mock.calls).toEqual([[url]])
    await view.screen('(Copied!)')
    await advance(1999)
    expect(view.frame()).toContain('(Copied!)')
    await advance(1)
    expect(view.frame()).not.toContain('(Copied!)')
    await view.press('c')
    await view.screen('(Copied!)')
    expect(io.copy).toHaveBeenCalledTimes(2)
  }
  expect(vi.getTimerCount()).toBe(0)
})

test('closing during a copy discards its late terminal write and confirmation timer', async () => {
  const io = loginIO()
  const copied = Promise.withResolvers<string>()
  io.copy.mockReturnValue(copied.promise)
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  {
    await using view = terminal(io.done)
    await showURL(io)
    await advance(3000)
    await view.press('c')
    expect(io.copy.mock.calls).toEqual([[url]])
    view.leave()
    copied.resolve('fixture-osc')
    await flush()
  }
  expect(write).not.toHaveBeenCalledWith('fixture-osc')
  expect(vi.getTimerCount()).toBe(0)
})

test('a failed copy leaves the current link available for another copy', async () => {
  const io = loginIO()
  const failure = new Error('fixture clipboard error')
  io.copy.mockRejectedValueOnce(failure).mockResolvedValueOnce('fixture-current-osc')
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  await using view = terminal(io.done)
  await showURL(io)
  await advance(3000)
  await view.press('c')
  await flush()
  expect(log.logError).toHaveBeenCalledWith(failure)
  expect(view.frame()).not.toContain('(Copied!)')
  await view.press('c')
  await view.screen('(Copied!)')
  expect(io.copy.mock.calls).toEqual([[url], [url]])
  expect(write).toHaveBeenCalledWith('fixture-current-osc')
  expect(io.start).toHaveBeenCalledTimes(1)
})

test('leaving during the retry delay cancels both pending timers', async () => {
  const io = loginIO()
  {
    await using view = terminal(io.done)
    await showURL(io)
    io.result.reject(new Error('fixture failure'))
    await flush()
    expect(view.frame()).toContain('fixture failure')
    await view.press('\r')
    expect(view.frame()).toContain('Retrying')
  }
  expect(vi.getTimerCount()).toBe(0)
  await advance(3000)
  expect(io.start).toHaveBeenCalledTimes(1)
})

test('a new login owns its URL, prompt delay and copy feedback after a failed attempt', async () => {
  const io = loginIO()
  const copied = Promise.withResolvers<string>()
  io.copy.mockReturnValueOnce(copied.promise)
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  await using view = terminal(io.done)
  const oldURL = await showURL(io)
  await advance(3000)
  await view.press('c')
  expect(io.copy.mock.calls).toEqual([[url]])
  io.result.reject(new Error('fixture failure'))
  await view.screen('fixture failure')
  const second = Promise.withResolvers<OpenAIOAuthTokens>()
  io.start.mockReturnValue(second.promise)
  await view.press('\r')
  await view.screen('Retrying')
  await advance(999)
  expect(io.start).toHaveBeenCalledTimes(1)
  await advance(1)
  const newURL = 'https://login.invalid/second'
  await showURL(io, newURL, 1)
  expect(io.start).toHaveBeenCalledTimes(2)
  expect(view.frame()).toContain('Opening browser')
  await oldURL('https://login.invalid/stale')
  copied.resolve('fixture-stale-osc')
  await advance(2999)
  expect(write).not.toHaveBeenCalledWith('fixture-stale-osc')
  expect(view.frame()).toContain('Opening browser')
  await advance(1)
  expect(view.frame()).toContain(newURL)
  expect(view.frame()).not.toContain('stale')
  expect(view.frame()).not.toContain('(Copied!)')
  second.resolve(tokens)
  await view.screen('Login successful')
  expect(io.install.mock.calls).toEqual([[tokens]])
  expect(io.notify).toHaveBeenCalledTimes(1)
})

test('manual code correction keeps the listener and Enter completes the successful login', async () => {
  const io = loginIO()
  io.install.mockResolvedValue('fixture override warning')
  await using view = terminal(io.done)
  await showURL(io)
  await advance(3000)
  await view.press('bad')
  await view.press('\r')
  expect(view.frame()).toContain('Invalid code')
  expect(io.manual).not.toHaveBeenCalled()
  await view.press('\r')
  expect(view.frame()).toContain('Retrying')
  await advance(1000)
  expect(view.frame()).toContain(url)
  expect(io.start).toHaveBeenCalledTimes(1)
  expect(io.cleanup).not.toHaveBeenCalled()
  await view.press('abc#fixture-state')
  await view.press('\r')
  expect(io.manual.mock.calls).toEqual([[{ authorizationCode: 'abc', state: 'fixture-state' }]])
  spyOn(storage, 'getOpenAIOAuthTokens').mockReturnValue(tokens)
  io.result.resolve(tokens)
  const frame = await view.screen('Login successful')
  expect(frame).toContain('fixture override warning')
  expect(frame).toContain('fixture@example.invalid')
  expect(io.notify).toHaveBeenCalledTimes(1)
  expect(io.done).not.toHaveBeenCalled()
  await view.press('\r')
  expect(io.done).toHaveBeenCalledTimes(1)
})
