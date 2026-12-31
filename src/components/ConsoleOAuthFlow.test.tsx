import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as auth from '../cli/handlers/auth.js'
import { CONSOLE_OAUTH_SCOPES } from '../constants/oauth.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import * as clipboard from '../ink/termio/osc.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as analytics from '../services/analytics/index.js'
import * as notifier from '../services/notifier.js'
import { AuthCodeListener } from '../services/oauth/auth-code-listener.js'
import { OAuthService } from '../services/oauth/index.js'
import type { OAuthTokens } from '../services/oauth/types.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as account from '../utils/auth.js'
import * as browser from '../utils/browser.js'
import * as config from '../utils/config.js'
import * as log from '../utils/log.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import { ConsoleOAuthFlow } from './ConsoleOAuthFlow.js'
import * as spinner from './Spinner.js'

const noop = () => {}
const url = 'https://login.invalid/first'
const claudeTokens: OAuthTokens = {
  accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: 4102444800000,
  scopes: ['user:inference'], subscriptionType: 'pro', rateLimitTier: null,
}

const consoleTokens: OAuthTokens = {
  ...claudeTokens, scopes: [...CONSOLE_OAUTH_SCOPES], refreshToken: null, subscriptionType: null,
}

beforeEach(() => {
  vi.useFakeTimers()
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(log, 'logError').mockImplementation(noop)
  spyOn(browser, 'openBrowser').mockResolvedValue(false)
  spyOn(AuthCodeListener.prototype, 'start').mockRejectedValue(new Error('Unexpected listener'))
  spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({ forceLoginOrgUUID: 'fixture-org' })
  spyOn(account, 'getOauthAccountInfo').mockReturnValue({
    accountUuid: 'fixture-account', emailAddress: 'fixture@example.invalid',
  })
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
  const result = Promise.withResolvers<OAuthTokens>()
  const start = spyOn(OAuthService.prototype, 'startOAuthFlow').mockReturnValue(result.promise)
  const cleanup = spyOn(OAuthService.prototype, 'cleanup').mockImplementation(noop)
  const manual = spyOn(OAuthService.prototype, 'handleManualAuthCodeInput').mockImplementation(noop)
  const install = spyOn(auth, 'installOAuthTokens').mockResolvedValue(undefined)
  const validate = spyOn(account, 'validateForceLoginOrg').mockResolvedValue({ valid: true })
  const notify = spyOn(notifier, 'sendNotification').mockResolvedValue(undefined)
  const copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
  const done = mock()
  return { result, start, cleanup, manual, install, validate, notify, copy, done }
}

async function flush() {
  await setImmediate()
  reconciler.flushPassiveEffects()
}

function terminal(
  io: ReturnType<typeof loginIO>,
  options: Omit<React.ComponentProps<typeof ConsoleOAuthFlow>, 'onDone'> = { forceLoginMethod: 'console' },
) {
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
        <ConsoleOAuthFlow onDone={io.done} {...options} />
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

test.each(['leave', 'unmount'])('discard the queued OAuth start on %s before the next tick', async action => {
  const io = loginIO()
  {
    await using view = terminal(io)
    if (action === 'leave') {
      view.leave()
      await flush()
    }
  }
  await flush()
  expect(io.cleanup).toHaveBeenCalledTimes(1)
  expect(io.start).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_oauth_flow_start', expect.anything())
})

test.each(['success', 'failure'])('leaving before installation discards a late URL and login %s', async result => {
  const io = loginIO()
  await using view = terminal(io)
  const show = await showURL(io)
  expect(view.frame()).toContain('Opening browser')
  view.leave()
  await show('https://login.invalid/stale')
  if (result === 'success') io.result.resolve(consoleTokens)
  else io.result.reject(new Error('OAuth sign-in was cancelled'))
  await flush()
  expect(io.cleanup).toHaveBeenCalledTimes(1)
  expect(io.install).not.toHaveBeenCalled()
  expect(io.validate).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_oauth_token_exchange_error', expect.anything())
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_oauth_error', expect.anything())
})

test.each(['success', 'failure'])('an in-flight installation loses ownership on exit before late %s', async outcome => {
  const io = loginIO()
  const installing = Promise.withResolvers<void>()
  io.install.mockReturnValue(installing.promise)
  await using view = terminal(io)
  const show = await showURL(io)
  await advance(3000)
  io.result.resolve(consoleTokens)
  await flush()
  expect(io.install).toHaveBeenCalledTimes(1)
  expect(io.install.mock.calls[0]?.[0]).toBe(consoleTokens)
  const assertCurrent = io.install.mock.calls[0]?.[1]
  if (typeof assertCurrent !== 'function') throw new Error('Missing login ownership check')
  expect(assertCurrent).not.toThrow()
  await show('https://login.invalid/obsolete')
  await flush()
  expect(view.frame()).toContain(url)
  view.leave()
  expect(assertCurrent).toThrow('cancelled')
  if (outcome === 'success') installing.resolve()
  else installing.reject(new Error('late installation failure'))
  await flush()
  expect(io.validate).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_oauth_error', expect.anything())
})

test('leaving after installation suppresses the notification from a late organization check', async () => {
  const io = loginIO()
  const validation = Promise.withResolvers<account.OrgValidationResult>()
  io.validate.mockReturnValue(validation.promise)
  await using view = terminal(io, { forceLoginMethod: 'claudeai' })
  await showURL(io)
  io.result.resolve(claudeTokens)
  await flush()
  expect(io.install).toHaveBeenCalledTimes(1)
  expect(io.validate).toHaveBeenCalledTimes(1)
  view.leave()
  validation.resolve({ valid: true })
  await flush()
  expect(io.notify).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
})

test('manual code correction reuses the listener and a rejected organization cannot complete login', async () => {
  const io = loginIO()
  io.validate.mockResolvedValue({ valid: false, message: 'fixture organization denied' })
  await using view = terminal(io, { forceLoginMethod: 'claudeai' })
  await showURL(io)
  expect(io.start.mock.calls[0]?.[1]).toEqual({
    loginWithClaudeAi: true, inferenceOnly: false, expiresIn: undefined, orgUUID: 'fixture-org',
  })
  expect(view.frame()).toContain('Subscription Plan')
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
  io.result.resolve(claudeTokens)
  const frame = await view.screen('fixture organization denied')
  expect(frame).toContain('Enter to retry')
  expect(io.validate).toHaveBeenCalledTimes(1)
  expect(io.notify).not.toHaveBeenCalled()
  expect(io.done).not.toHaveBeenCalled()
})

test('platform help returns to the chooser and Console completes only on Enter after validation', async () => {
  const io = loginIO()
  await using view = terminal(io, { startingMessage: 'fixture login options' })
  expect(await view.screen('Select login method')).toContain('fixture login options')
  await view.press('\x1b[B')
  await view.press('\x1b[B')
  await view.press('\r')
  expect(view.frame()).toContain('Using 3rd-party platforms')
  await view.press('\r')
  expect(view.frame()).toContain('Select login method')
  expect(io.start).not.toHaveBeenCalled()
  await view.press('\x1b[B')
  await view.press('\r')
  await showURL(io)
  expect(io.start.mock.calls[0]?.[1]).toEqual({
    loginWithClaudeAi: false, inferenceOnly: false, expiresIn: undefined, orgUUID: 'fixture-org',
  })
  io.result.resolve(consoleTokens)
  const frame = await view.screen('Login successful')
  expect(frame).toContain('fixture@example.invalid')
  expect(io.install).toHaveBeenCalledTimes(1)
  expect(io.validate).toHaveBeenCalledTimes(1)
  expect(io.notify).toHaveBeenCalledTimes(1)
  expect(io.done).not.toHaveBeenCalled()
  await view.press('\r')
  expect(io.done).toHaveBeenCalledTimes(1)
})

test('a failed Console installation returns to the chooser and permits a fresh Claude login', async () => {
  const io = loginIO()
  io.install.mockRejectedValueOnce(new Error('fixture installation failed'))
  await using view = terminal(io, {})
  await view.screen('Select login method')
  await view.press('\x1b[B')
  await view.press('\r')
  const first = await showURL(io)
  io.result.resolve(consoleTokens)
  await view.screen('fixture installation failed')
  expect(io.validate).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  await view.press('\r')
  await advance(1000)
  expect(view.frame()).toContain('Select login method')
  expect(io.start).toHaveBeenCalledTimes(1)
  const second = Promise.withResolvers<OAuthTokens>()
  io.start.mockReturnValue(second.promise)
  await view.press('\r')
  await showURL(io, 'https://login.invalid/second', 1)
  expect(io.start.mock.calls.map(call => call[1]?.loginWithClaudeAi)).toEqual([false, true])
  await first(url)
  await advance(3000)
  expect(view.frame()).toContain('https://login.invalid/second')
  second.resolve(claudeTokens)
  await view.screen('Login successful')
  expect(io.install.mock.calls.map(call => call[0])).toEqual([consoleTokens, claudeTokens])
  expect(io.validate).toHaveBeenCalledTimes(1)
  expect(io.notify).toHaveBeenCalledTimes(1)
  await view.press('\r')
  expect(io.done).toHaveBeenCalledTimes(1)
})

test.each(['leave', 'complete'])('setup-token displays a one-year token without installing it: %s', async action => {
  const io = loginIO()
  await using view = terminal(io, { mode: 'setup-token' })
  await showURL(io)
  expect(io.start.mock.calls[0]?.[1]).toEqual({
    loginWithClaudeAi: true, inferenceOnly: true, expiresIn: 365 * 24 * 60 * 60, orgUUID: 'fixture-org',
  })
  io.result.resolve({ ...claudeTokens, refreshToken: null })
  expect(await view.screen('Long-lived authentication token')).toContain(claudeTokens.accessToken)
  expect(io.install).not.toHaveBeenCalled()
  expect(io.validate).not.toHaveBeenCalled()
  expect(io.notify).not.toHaveBeenCalled()
  await view.press('\r')
  await advance(499)
  expect(io.done).not.toHaveBeenCalled()
  if (action === 'leave') view.leave()
  await advance(1)
  expect(io.done).toHaveBeenCalledTimes(action === 'complete' ? 1 : 0)
})

test('the three-second paste hint and two-second copy feedback belong to the current page', async () => {
  const io = loginIO()
  io.copy.mockResolvedValue('fixture-osc')
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  await using view = terminal(io)
  await showURL(io)
  await advance(2999)
  expect(view.frame()).not.toContain(url)
  await advance(1)
  expect(view.frame()).toContain(url)
  await view.press('c')
  await view.screen('(Copied!)')
  expect(write).toHaveBeenCalledWith('fixture-osc')
  await advance(1999)
  expect(view.frame()).toContain('(Copied!)')
  await advance(1)
  expect(view.frame()).not.toContain('(Copied!)')
  await view.press('c')
  await view.screen('(Copied!)')
  expect(io.copy.mock.calls).toEqual([[url], [url]])
})

test('a failed clipboard write leaves the current URL available for another copy', async () => {
  const io = loginIO()
  const failure = new Error('fixture clipboard unavailable')
  const first = Promise.withResolvers<string>()
  io.copy.mockReturnValueOnce(first.promise)
  await using view = terminal(io)
  await showURL(io)
  await advance(3000)
  await view.press('c')
  expect(io.copy.mock.calls).toEqual([[url]])
  first.reject(failure)
  await flush()
  expect(log.logError).toHaveBeenCalledWith(failure)
  expect(view.frame()).not.toContain('(Copied!)')
  expect(view.frame()).toContain(url)
  expect(view.frame()).toEndWith('Paste code here if prompted >')
  await view.press('c')
  expect(io.copy.mock.calls).toEqual([[url], [url]])
  await view.screen('(Copied!)')
  expect(io.start).toHaveBeenCalledTimes(1)
})

test('leaving while copying prevents a late OSC write or a new timer', async () => {
  const io = loginIO()
  const copied = Promise.withResolvers<string>()
  io.copy.mockReturnValue(copied.promise)
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  await using view = terminal(io)
  await showURL(io)
  await advance(3000)
  await view.press('c')
  expect(io.copy.mock.calls).toEqual([[url]])
  view.leave()
  copied.resolve('fixture-late-osc')
  await flush()
  expect(write).not.toHaveBeenCalledWith('fixture-late-osc')
})

test('retrying a failed setup-token ignores the previous URL and clipboard reply', async () => {
  const io = loginIO()
  const copied = Promise.withResolvers<string>()
  io.copy.mockReturnValue(copied.promise)
  using write = spyOn(process.stdout, 'write').mockReturnValue(true)
  await using view = terminal(io, { mode: 'setup-token' })
  const first = await showURL(io)
  await advance(3000)
  await view.press('c')
  expect(io.copy.mock.calls).toEqual([[url]])
  io.result.reject(new Error('fixture exchange failure'))
  await view.screen('fixture exchange failure')
  const second = Promise.withResolvers<OAuthTokens>()
  io.start.mockReturnValue(second.promise)
  await view.press('\r')
  await view.screen('Retrying')
  await advance(999)
  expect(io.start).toHaveBeenCalledTimes(1)
  await advance(1)
  const currentURL = 'https://login.invalid/second'
  await showURL(io, currentURL, 1)
  expect(io.start).toHaveBeenCalledTimes(2)
  expect(view.frame()).toContain('Opening browser')
  await first('https://login.invalid/stale')
  copied.resolve('fixture-obsolete-osc')
  await advance(2999)
  expect(write).not.toHaveBeenCalledWith('fixture-obsolete-osc')
  expect(view.frame()).toContain('Opening browser')
  await advance(1)
  expect(view.frame()).toContain(currentURL)
  expect(view.frame()).not.toContain('stale')
  expect(view.frame()).not.toContain('(Copied!)')
})

test('an exchange error preserves the SSL hint and leaving cancels a scheduled restart', async () => {
  const io = loginIO()
  await using view = terminal(io, { mode: 'setup-token' })
  await showURL(io)
  io.result.reject(Object.assign(new Error('Token exchange failed'), { code: 'CERT_HAS_EXPIRED' }))
  expect(await view.screen('SSL certificate error')).toContain('CERT_HAS_EXPIRED')
  await view.press('\r')
  await view.screen('Retrying')
  view.leave()
  expect(vi.getTimerCount()).toBe(0)
  await advance(3000)
  expect(io.start).toHaveBeenCalledTimes(1)
})
