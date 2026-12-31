import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import React from 'react'
import reconciler from '../../ink/reconciler.js'
import { createRoot } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as config from '../config.js'
import * as settings from '../settings/settings.js'
import { withTimeout } from '../sleep.js'
import * as setup from './backends/it2Setup.js'
import { It2SetupPrompt } from './It2SetupPrompt.js'

const noop = () => {}

afterEach(() => mock.restore())

async function openPrompt(manager: setup.PythonPackageManager | null, tmuxAvailable: boolean) {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  const save = spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
  const detect = spyOn(setup, 'detectPythonPackageManager').mockResolvedValue(manager)
  const install = spyOn(setup, 'installIt2').mockResolvedValue({ success: false, error: 'Installer unavailable' })
  const verify = spyOn(setup, 'verifyIt2Setup').mockResolvedValue({ success: false, error: 'API unavailable' })
  const markComplete = spyOn(setup, 'markIt2SetupComplete').mockImplementation(noop)
  const preferTmux = spyOn(setup, 'setPreferTmuxOverIterm2').mockImplementation(noop)
  const done = Promise.withResolvers<'installed' | 'use-tmux' | 'cancelled'>()
  const onDone = mock(done.resolve)
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 128, rows: 36, isTTY: false })
  let frame = ''
  let next = Promise.withResolvers<void>()
  function onFrame(chunk: string) {
    const text = Bun.stripANSI(chunk).trim()
    if (!text) return
    frame = text
    next.resolve()
    next = Promise.withResolvers<void>()
  }
  stdout.setEncoding('utf8').on('data', onFrame)
  async function screen(label: string) {
    while (!frame.includes(label)) {
      await withTimeout(next.promise, 1500, 'Expected ' + label + ' in ' + frame)
    }
    return frame
  }
  function press(key: string) {
    reconciler.flushPassiveEffects()
    stdin.write(key)
  }
  async function exit(key: string, result: 'use-tmux' | 'cancelled') {
    expect(onDone).not.toHaveBeenCalled()
    expect(preferTmux).not.toHaveBeenCalled()
    press(key)
    expect(await withTimeout(done.promise, 1500, 'Setup did not exit')).toBe(result)
    deepStrictEqual(onDone.mock.calls, [[result]])
    deepStrictEqual(preferTmux.mock.calls, result === 'use-tmux' ? [[true]] : [])
    expect(markComplete).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  }

  const panel = await createRoot({ stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  async function close() {
    try {
      panel.unmount()
      await panel.waitUntilExit()
    } finally {
      stdout.off('data', onFrame)
      stdin.destroy()
      stdout.destroy()
    }
    expect(stdin.listenerCount('readable')).toBe(0)
  }
  try {
    panel.render(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
          activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
          handlerRegistryRef={{ current: new Map() }}>
          <It2SetupPrompt onDone={onDone} tmuxAvailable={tmuxAvailable} />
        </KeybindingProvider>
      </AppStoreContext.Provider>,
    )
    const initial = await screen(manager
      ? 'Uses ' + manager + ' to install the it2 CLI tool'
      : 'Requires Python (uvx, pipx, or pip)',
    )
    reconciler.flushPassiveEffects()
    expect(detect).toHaveBeenCalledTimes(1)
    expect(initial).toContain('Install it2 now')
    return { initial, install, verify, screen, press, exit, [Symbol.asyncDispose]: close }
  } catch (error) {
    await close()
    throw error
  }
}

test('missing package manager offers cancellation without installation or an unavailable tmux', async () => {
  await using prompt = await openPrompt(null, false)
  expect(prompt.initial).not.toContain('Use tmux instead')
  prompt.press('1')
  const failure = await prompt.screen('No Python package manager found (uvx, pipx, or pip)')
  expect(failure).not.toContain('Use tmux instead')
  expect(failure).toContain('Cancel')
  await prompt.exit('\x1b', 'cancelled')
  expect(prompt.install).not.toHaveBeenCalled()
  expect(prompt.verify).not.toHaveBeenCalled()
})

test('failed installation shows the detected manager and only opts into tmux on selection', async () => {
  await using prompt = await openPrompt('pipx', true)
  prompt.press('1')
  const failure = await prompt.screen('Installer unavailable')
  expect(failure).toContain('Installation failed')
  expect(failure).toContain('pipx install it2')
  expect(failure).toContain('Try again')
  expect(failure).toContain('Use tmux instead')
  await prompt.exit('2', 'use-tmux')
  deepStrictEqual(prompt.install.mock.calls, [['pipx']])
  expect(prompt.verify).not.toHaveBeenCalled()
})

test('Enter verifies after installation and retry replaces the error without reinstalling', async () => {
  await using prompt = await openPrompt('uvx', true)
  prompt.install.mockResolvedValue({ success: true, packageManager: 'uvx' })
  prompt.verify.mockResolvedValueOnce({ success: false, error: 'API disabled' })
  prompt.press('1')
  const instructions = await prompt.screen('Press Enter when ready to verify')
  expect(instructions).toContain('Enable the Python API in iTerm2')
  expect(prompt.verify).not.toHaveBeenCalled()
  prompt.press('\r')
  const failure = await prompt.screen('API disabled')
  expect(failure).toContain('Verification failed')
  expect(failure).toContain('Try again')
  prompt.press('1')
  const retry = await prompt.screen('API unavailable')
  expect(retry).not.toContain('API disabled')
  expect(retry).toContain('Cancel')
  await prompt.exit('3', 'cancelled')
  deepStrictEqual(prompt.install.mock.calls, [['uvx']])
  expect(prompt.verify).toHaveBeenCalledTimes(2)
})
