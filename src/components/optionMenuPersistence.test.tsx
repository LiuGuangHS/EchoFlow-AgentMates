import '../../preload.ts'
import axios from 'axios'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert/strict'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import * as bootstrap from '../bootstrap/state.js'
import privacyCommand from '../commands/privacy-settings/index.js'
import { call as privacySettings } from '../commands/privacy-settings/privacy-settings.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as paths from '../memdir/paths.js'
import * as analytics from '../services/analytics/index.js'
import * as grove from '../services/api/grove.js'
import * as dream from '../services/autoDream/config.js'
import * as lock from '../services/autoDream/consolidationLock.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { LocalJSXCommandOnDone } from '../types/command.js'
import { asSessionId } from '../types/ids.js'
import * as auth from '../utils/auth.js'
import * as browser from '../utils/browser.js'
import * as memory from '../utils/claudemd.js'
import * as env from '../utils/envUtils.js'
import * as http from '../utils/http.js'
import * as log from '../utils/log.js'
import * as versions from '../utils/memory/versions.js'
import * as privacy from '../utils/privacyLevel.js'
import { processSlashCommand } from '../utils/processUserInput/processSlashCommand.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import { MemoryFileSelector } from './memory/MemoryFileSelector.js'

const noop = () => {}

beforeEach(() => {
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(log, 'logError').mockImplementation(noop)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
})

afterEach(() => {
  mock.restore()
  grove.getGroveSettings.cache.clear?.()
})

function terminal(child: React.ReactNode) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 144, rows: 48 })
  let frame = ''
  let change = Promise.withResolvers<void>()
  stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).trim()
    if (!text) return
    frame = text
    change.resolve()
    change = Promise.withResolvers<void>()
  })
  const app = renderSync(
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {child}
      </KeybindingProvider>
    </AppStoreContext.Provider>,
    { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false },
  )
  return {
    async screen(label: string) {
      while (!frame.includes(label)) await withTimeout(change.promise, 2000, 'Missing ' + label + '\n' + frame)
      return frame
    },
    async press(...keys: string[]) {
      for (const key of keys) {
        reconciler.flushPassiveEffects()
        stdin.write(key)
        await setImmediate()
      }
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

function groveAccount(enabled: boolean | null, domainExcluded = false) {
  spyOn(auth, 'isConsumerSubscriber').mockReturnValue(true)
  const account = spyOn(auth, 'getOauthAccountUuid').mockReturnValue('fixture-account')
  spyOn(grove, 'isQualifiedForGrove').mockResolvedValue(true)
  spyOn(grove, 'getGroveNoticeConfig').mockResolvedValue({
    success: true,
    data: { grove_enabled: true, domain_excluded: domainExcluded, notice_is_grace_period: true, notice_reminder_frequency: null },
  })
  spyOn(grove, 'markGroveNoticeViewed').mockResolvedValue(undefined)
  spyOn(privacy, 'isEssentialTrafficOnly').mockReturnValue(false)
  const retry = spyOn(http, 'withOAuth401Retry').mockImplementation(request => request())
  spyOn(http, 'getAuthHeaders').mockReturnValue({ headers: {} })
  const read = spyOn(axios, 'get').mockResolvedValue({ data: { grove_enabled: enabled, grove_notice_viewed_at: null } })
  const patch = spyOn(axios, 'patch').mockResolvedValue({})
  const completion = Promise.withResolvers<string | undefined>()
  const done = mock<LocalJSXCommandOnDone>(message => completion.resolve(message))
  return { account, retry, read, patch, done, result: () => withTimeout(completion.promise, 2000, 'Privacy dialog did not close') }
}

test('an aborted privacy command skips the dialog before looking up the account', async () => {
  const { account, done, read } = groveAccount(false)
  const abortController = new AbortController()
  abortController.abort()
  expect(await privacySettings(done, { abortController })).toBeNull()
  expect(done.mock.calls).toEqual([[undefined, { display: 'skip' }]])
  expect(account).not.toHaveBeenCalled()
  expect(grove.isQualifiedForGrove).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

test('privacy opt-out keeps the confirmed value after a failed PATCH and retries the same choice', async () => {
  const { read, patch, done, result } = groveAccount(true)
  patch.mockRejectedValueOnce(new Error('fixture failure'))
  await using view = terminal(await privacySettings(done))
  expect(await view.screen('Help improve Claude')).toMatch(/Help improve Claude\s+true/)
  await view.press('\r')
  const failed = await view.screen('Failed to save')
  expect(failed).toMatch(/Help improve Claude\s+true/)
  expect(failed).not.toContain('fixture failure')
  expect(done).not.toHaveBeenCalled()
  expect(log.logError).toHaveBeenCalledTimes(1)
  read.mockResolvedValue({ data: { grove_enabled: false, grove_notice_viewed_at: null } })
  await view.press(' ')
  expect(await view.screen('false')).not.toContain('Failed to save')
  expect(patch.mock.calls.map(([, body]) => body)).toEqual([{ grove_enabled: false }, { grove_enabled: false }])
  await view.press('\x1b')
  expect(await result()).toBe('"Help improve Claude" set to false.')
  expect(read).toHaveBeenCalledTimes(2)
  expect(analytics.logEvent).toHaveBeenCalledWith('tengu_grove_policy_toggled', { state: false, location: 'settings' })
})

test('an unconfirmed terms choice stays open for retry without a submission event', async () => {
  const { read, patch, done, result } = groveAccount(null)
  patch.mockRejectedValueOnce(new Error('fixture failure'))
  await using view = terminal(await privacySettings(done))
  await view.screen('Accept terms')
  await view.press('\r')
  expect(done).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_submitted', expect.anything())
  expect(await view.screen('Failed to save')).toContain('Not now')
  read.mockResolvedValue({ data: { grove_enabled: true, grove_notice_viewed_at: null } })
  await view.press('\r')
  expect(await result()).toBe('"Help improve Claude" set to true.')
  expect(patch.mock.calls.map(([, body]) => body)).toEqual([{ grove_enabled: true }, { grove_enabled: true }])
  expect(analytics.logEvent).toHaveBeenCalledWith('tengu_grove_policy_submitted', { state: true, dismissable: true })
})

test('a pending privacy change keeps the old value and ignores additional toggles until it completes', async () => {
  const { patch, done } = groveAccount(false)
  const pending = Promise.withResolvers<void>()
  patch.mockReturnValue(pending.promise)
  await using view = terminal(await privacySettings(done))
  await view.screen('Help improve Claude')
  await view.press('\t', '\r', ' ')
  expect(patch).toHaveBeenCalledTimes(1)
  expect(await view.screen('Saving')).toMatch(/Help improve Claude\s+false/)
  pending.resolve()
  expect(await view.screen('true')).not.toContain('Saving')
  expect(done).not.toHaveBeenCalled()
})

test('a domain exclusion still blocks changes and allows Escape', async () => {
  const { patch, done, result } = groveAccount(false, true)
  await using view = terminal(await privacySettings(done))
  await view.screen('false (for emails with your domain)')
  await view.press('\r', '\t', ' ', '\x1b')
  expect(await result()).toBe('Privacy settings dialog dismissed')
  expect(patch).not.toHaveBeenCalled()
  expect(done).toHaveBeenCalledTimes(1)
})

test.each(['unchanged', 'failed', 'pending'])('Escape never claims a saved value for a privacy setting (%s)', async state => {
  const { read, patch, done, result } = groveAccount(true)
  const pending = Promise.withResolvers<void>()
  if (state === 'pending') patch.mockReturnValue(pending.promise)
  if (state === 'failed') patch.mockRejectedValue(new Error('save failed'))
  await using view = terminal(await privacySettings(done))
  await view.screen('Help improve Claude')
  if (state !== 'unchanged') {
    await view.press('\r')
    await view.screen(state === 'failed' ? 'Failed to save' : 'Saving')
  }
  await view.press('\x1b')
  const message = await result()
  if (state === 'pending') expect(message).toContain('still pending')
  else if (state === 'failed') expect(message).toContain('Unable to confirm')
  else expect(message).toBe('Privacy settings dialog dismissed')
  expect(message).not.toMatch(/set to|not saved|true|false/i)
  pending.resolve()
  await setImmediate()
  expect(done.mock.calls).toEqual([[message, { display: 'system' }]])
  expect(read).toHaveBeenCalledTimes(1)
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_toggled', expect.anything())
})

test.each([true, null])('a privacy readback of %p cannot confirm an opt-out', async value => {
  const { read, done, result } = groveAccount(true)
  await using view = terminal(await privacySettings(done))
  await view.screen('Help improve Claude')
  await view.press('\r')
  await view.screen('false')
  read.mockResolvedValue({ data: { grove_enabled: value, grove_notice_viewed_at: null } })
  await view.press('\x1b')
  expect(await result()).toContain('Unable to confirm')
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_toggled', expect.anything())
})

test.each(['unmount', 'session', 'account', 'abort'])('a late privacy confirmation stays with its owner after %s', async change => {
  const { account, retry, read, done } = groveAccount(false)
  const session = spyOn(bootstrap, 'getSessionId').mockReturnValue(asSessionId('original'))
  const abortController = new AbortController()
  const checking = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  {
    await using view = terminal(await privacySettings(done, { abortController }))
    await view.screen('Help improve Claude')
    await view.press('\r')
    await view.screen('true')
    read.mockResolvedValue({ data: { grove_enabled: true, grove_notice_viewed_at: null } })
    retry.mockImplementationOnce(async request => {
      const response = request()
      checking.resolve()
      await pending.promise
      return response
    })
    await view.press('\x1b')
    await withTimeout(checking.promise, 2000, 'Missing confirmation read')
    if (change === 'session') session.mockReturnValue(asSessionId('replacement'))
    if (change === 'account') account.mockReturnValue('new-account')
    if (change === 'abort') abortController.abort()
    if (change !== 'unmount') {
      pending.resolve()
      await setImmediate()
      expect(done.mock.calls).toEqual([[undefined, { display: 'skip' }]])
    }
  }
  if (change === 'unmount') {
    pending.resolve()
    await setImmediate()
    expect(done).not.toHaveBeenCalled()
  }
  if (change === 'session' || change === 'account') {
    read.mockResolvedValue({ data: { grove_enabled: false, grove_notice_viewed_at: null } })
    await using next = terminal(await privacySettings(mock()))
    expect(await next.screen('Help improve Claude')).toMatch(/Help improve Claude\s+false/)
    expect(read).toHaveBeenCalledTimes(3)
  }
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_toggled', expect.anything())
})

test.each([false, null])('the old privacy menu cannot write after an account switch (initial value %p)', async enabled => {
  const { account, patch, done } = groveAccount(enabled)
  await using view = terminal(await privacySettings(done))
  await view.screen(enabled === null ? 'Accept terms' : 'Help improve Claude')
  account.mockReturnValue('replacement')
  await view.press('\r')
  expect(patch).not.toHaveBeenCalled()
  expect(done.mock.calls).toEqual([[undefined, { display: 'skip' }]])
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_submitted', expect.anything())
})

test('the slash command delivers a confirmed privacy change only as local system output', async () => {
  spyOn(auth, 'hasAnthropicApiKeyAuth').mockReturnValue(false)
  const { read } = groveAccount(false)
  const tools = createToolUseContext(getDefaultAppState(), { commands: [privacyCommand], isNonInteractiveSession: false })
  const opened = Promise.withResolvers<React.ReactNode>()
  const output = processSlashCommand('/privacy-settings', [], [], [], {
    ...tools,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: noop, onChangeAPIKey: noop,
  }, overlay => opened.resolve(overlay?.jsx))
  await using view = terminal(await withTimeout(opened.promise, 2000, 'Privacy menu did not open'))
  await view.screen('Help improve Claude')
  read.mockResolvedValue({ data: { grove_enabled: true, grove_notice_viewed_at: null } })
  await view.press('\r')
  await view.screen('true')
  await view.press('\x1b')
  const { messages, shouldQuery } = await withTimeout(output, 2000, 'Privacy command did not finish')
  expect(shouldQuery).toBe(false)
  expect(messages).toMatchObject([
    { type: 'system', subtype: 'local_command' },
    { type: 'system', subtype: 'local_command', content: '<local-command-stdout>"Help improve Claude" set to true.</local-command-stdout>' },
  ])
})

test.each(['cancel', 'unmount'])('a late terms response after %s cannot submit or finish again', async action => {
  const { patch, done, result } = groveAccount(null)
  const pending = Promise.withResolvers<void>()
  patch.mockReturnValue(pending.promise)
  {
    await using view = terminal(await privacySettings(done))
    await view.screen('Accept terms')
    await view.press('\r')
    expect(patch).toHaveBeenCalledTimes(1)
    if (action === 'cancel') {
      await view.press('\x1b')
      expect(await result()).toBe('Privacy settings dialog closed while a save was still pending. Check your privacy settings to confirm the result.')
    }
  }
  pending.resolve()
  await setImmediate()
  expect(done).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0)
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_grove_policy_submitted', expect.anything())
})

const project = join('/tmp', 'memory-project')
const profile = join('/tmp', 'memory-profile')

function memoryPicker(files: memory.MemoryFileInfo[] = []) {
  spyOn(bootstrap, 'getOriginalCwd').mockReturnValue(project)
  spyOn(browser, 'openPath').mockResolvedValue(false)
  spyOn(env, 'getClaudeConfigHomeDir').mockReturnValue(profile)
  spyOn(versions, 'projectIsInGitRepo').mockReturnValue(false)
  spyOn(memory, 'getMemoryFiles').mockReturnValue(Promise.resolve(files))
  spyOn(paths, 'isAutoMemoryEnabled').mockReturnValue(true)
  spyOn(paths, 'getAutoMemPath').mockReturnValue(join(project, 'auto'))
  spyOn(dream, 'isAutoDreamEnabled').mockReturnValue(false)
  spyOn(lock, 'readLastConsolidatedAt').mockResolvedValue(0)
  const write = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  const select = mock()
  const cancel = mock()
  const picker = <React.Suspense fallback={null}>
    <MemoryFileSelector onSelect={select} onCancel={cancel} />
  </React.Suspense>
  return { picker, write, select, cancel }
}

test.each([
  { label: 'Auto-dream', keys: ['\x1b[A'], edit: { autoDreamEnabled: true }, event: 'tengu_auto_dream_toggled', enabled: true },
  { label: 'Auto-memory', keys: ['\x1b[A', '\x1b[A'], edit: { autoMemoryEnabled: false }, event: 'tengu_auto_memory_toggled', enabled: false },
])('$label keeps the old value and only reports a successful retry', async ({ label, keys, edit, event, enabled }) => {
  const { picker, write, select, cancel } = memoryPicker()
  write.mockReturnValueOnce({ error: new SyntaxError('invalid private file') })
  await using view = terminal(picker)
  await view.screen('Auto-dream: off')
  await view.press(...keys, '\r')
  deepStrictEqual(write.mock.calls, [['userSettings', edit]])
  expect(analytics.logEvent).not.toHaveBeenCalledWith(event, expect.anything())
  const failed = await view.screen('Failed to save ' + label)
  expect(failed).toContain(label + (enabled ? ': off' : ': on'))
  expect(failed).not.toContain('invalid private file')
  await view.press('\r')
  expect(await view.screen(label + (enabled ? ': on' : ': off'))).not.toContain('Failed to save')
  deepStrictEqual(write.mock.calls, [['userSettings', edit], ['userSettings', edit]])
  expect(analytics.logEvent).toHaveBeenCalledWith(event, { enabled })
  expect(select).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
})

test('existing memory files keep imported paths selectable and omit AutoMem and TeamMem entries', async () => {
  const parent = join(project, 'CLAUDE.md')
  const child = join(project, '子目录', 'notes.md')
  const { picker, write, select } = memoryPicker([
    { type: 'AutoMem', path: join(project, 'private-auto.md'), content: '' },
    { type: 'User', path: join(profile, 'CLAUDE.md'), content: '' },
    { type: 'TeamMem', path: join(project, 'private-team.md'), content: '' },
    { type: 'Project', path: parent, content: '' },
    { type: 'Project', path: child, parent, content: '' },
  ])
  await using view = terminal(picker)
  const frame = await view.screen('notes.md')
  expect(frame).not.toMatch(/private-auto|private-team|\(new\)/)
  expect(frame.match(/User memory|Project memory/g)).toEqual(['User memory', 'Project memory'])
  expect(frame).toContain('@-imported')
  expect(frame).toContain('Open auto-memory folder')
  await view.press('\x1b[B', '\x1b[B', '\r')
  expect(select.mock.calls).toEqual([[child]])
  expect(browser.openPath).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})
