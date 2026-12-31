import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as companion from '../../buddy/companion.js'
import instances from '../../ink/instances.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import { renderSync } from '../../ink/root.js'
import { getDefaultAppState } from '../../state/AppState.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { withTimeout } from '../../utils/sleep.js'
import buddy from './index.js'

afterEach(() => mock.restore())

async function openBuddy(args: string) {
  spyOn(companion, 'getCompanion').mockReturnValue({
    ...companion.rollWithSeed('buddy-test').bones,
    name: 'Pixel',
    personality: 'Curious',
    hatchedAt: 1,
  })
  const context = createToolUseContext(getDefaultAppState(), {
    commands: [buddy],
    isNonInteractiveSession: false,
  })
  const done = Promise.withResolvers<void>()
  const onDone = mock<LocalJSXCommandOnDone>(() => done.resolve())
  const { call } = await buddy.load()
  const node = await call(onDone, {
    ...context,
    options: { ...context.options, theme: 'dark', ideInstallationStatus: null },
    onChangeAPIKey: mock(),
    setMessages: mock(),
  }, args)
  return { node, onDone, done: done.promise, getState: context.getAppState }
}

test.each(['q', '\r'])('buddy info dismisses on a terminal %j keypress', async sequence => {
  const { node, onDone } = await openBuddy('info')
  const stdin = new PassThrough()
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 32 })
  const ready = Promise.withResolvers<void>()
  stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (Bun.stripANSI(chunk).includes('Press q or Enter to dismiss')) ready.resolve()
  })
  const app = renderSync(node, { stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
  try {
    await withTimeout(ready.promise, 1500, 'Missing buddy info')
    const terminal = instances.get(stdout)
    if (!terminal) throw new Error('Missing Ink terminal')
    const press = (input: string) => {
      const [keys] = parseMultipleKeypresses(INITIAL_STATE, input)
      expect(keys).toHaveLength(1)
      const [key] = keys
      if (key?.kind !== 'key') throw new Error('Expected a terminal key')
      terminal.dispatchKeyboardEvent(key)
    }
    press('\x1b[200~return\x1b[201~')
    press('\x1b[200~q\x1b[201~')
    expect(onDone).not.toHaveBeenCalled()
    press(sequence)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith()
  } finally {
    try {
      app.unmount()
      await app.waitUntilExit()
    } finally {
      app.cleanup()
      stdin.destroy()
      stdout.destroy()
    }
  }
})

test('buddy pet updates the session and returns a system message', async () => {
  const { node, done, getState, onDone } = await openBuddy('pet')
  const before = getState()
  await using terminal = renderTestTerminal(node)
  await withTimeout(done, 1500, 'Missing pet acknowledgement')
  expect(getState().companionPetAt).toBeGreaterThan(0)
  expect(getState().toolPermissionContext).toBe(before.toolPermissionContext)
  expect(onDone).toHaveBeenCalledTimes(1)
  expect(onDone).toHaveBeenCalledWith('You pet Pixel! ♥', { display: 'system' })
})
