import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as bootstrap from '../../bootstrap/state.js'
import * as inputs from '../../components/TextInput.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as analytics from '../../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as auth from '../../utils/auth.js'
import * as logging from '../../utils/log.js'
import * as permissions from '../../utils/permissions/PermissionUpdate.js'
import type { PermissionUpdate } from '../../utils/permissions/PermissionUpdateSchema.js'
import { processSlashCommand } from '../../utils/processUserInput/processSlashCommand.js'
import type { ProcessUserInputContext } from '../../utils/processUserInput/processUserInput.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'
import addDir from './index.js'
import * as validation from './validation.js'

const noop = () => {}
let workspace: string

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'command-add-dir-'))
  spyOn(auth, 'hasAnthropicApiKeyAuth').mockReturnValue(false)
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(logging, 'logError').mockImplementation(noop)
  spyOn(bootstrap, 'getAdditionalDirectoriesForClaudeMd').mockReturnValue([])
  spyOn(bootstrap, 'setAdditionalDirectoriesForClaudeMd').mockImplementation(noop)
  spyOn(permissions, 'persistPermissionUpdate').mockReturnValue('saved')
  spyOn(SandboxManager, 'refreshConfig').mockImplementation(noop)
})

afterEach(async () => {
  mock.restore()
  await rm(workspace, { recursive: true, force: true })
})

function command(args = '') {
  const store = createStore(getDefaultAppState())
  const tools = createToolUseContext(store.getState(), { commands: [addDir], isNonInteractiveSession: false })
  const context: ProcessUserInputContext = {
    ...tools, getAppState: store.getState, setAppState: store.setState,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    onChangeAPIKey: mock(), setMessages: mock(),
  }
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 160, rows: 40, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const app = renderSync(null, { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  const result = processSlashCommand('/add-dir ' + args, [], [], [], context, overlay => {
    app.rerender(
      <AppStoreContext.Provider value={store}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
          activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
          handlerRegistryRef={{ current: new Map() }}>
          {overlay?.jsx}
        </KeybindingProvider>
      </AppStoreContext.Provider>,
    )
  })
  const directories = () => store.getState().toolPermissionContext.additionalWorkingDirectories
  return {
    stdin, directories,
    async screen(text: string) {
      const deadline = Date.now() + 1500
      while (!frame.includes(text) && Date.now() < deadline) await Bun.sleep(5)
      expect(frame).toContain(text)
      return frame
    },
    async output() {
      const { messages, shouldQuery } = await result
      expect(shouldQuery).toBe(false)
      const message = messages.at(-1)
      if (message?.type !== 'user' || typeof message.message.content !== 'string') {
        throw new Error('Missing /add-dir command output')
      }
      return Bun.stripANSI(message.message.content)
    },
    expectNoGrant() {
      expect(directories().size).toBe(0)
      expect(bootstrap.setAdditionalDirectoriesForClaudeMd).not.toHaveBeenCalled()
      expect(SandboxManager.refreshConfig).not.toHaveBeenCalled()
      expect(permissions.persistPermissionUpdate).not.toHaveBeenCalled()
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

test.each([
  ['NUL', 'Path contains null bytes'],
  ['missing', 'was not found'],
  ['file', 'is not a directory'],
  ['covered', 'is already accessible'],
  ['exception', 'fixture validation error'],
])('/add-dir reports the same %s failure for arguments and input without granting access', async (kind, reason) => {
  const path = join(workspace, kind === 'NUL' ? 'bad\0path' : kind)
  if (kind === 'file') await writeFile(path, 'fixture')
  if (kind === 'covered') {
    await mkdir(path)
    spyOn(bootstrap, 'getOriginalCwd').mockReturnValue(workspace)
  }
  if (kind === 'exception') {
    spyOn(validation, 'validateDirectoryForWorkspace').mockRejectedValue(new Error(reason))
  }
  {
    await using direct = command(path)
    expect(await direct.output()).toContain(reason)
    direct.expectNoGrant()
  }
  using input = spyOn(inputs, 'default')
  await using interactive = command()
  await interactive.screen('Enter the path to the directory')
  await input.mock.calls.at(-1)![0].onSubmit?.(path)
  await interactive.screen(reason)
  interactive.stdin.write('\x1b')
  expect(await interactive.output()).toContain('Did not add a working directory.')
  interactive.expectNoGrant()
})

test('/add-dir ignores validation success after cancelling interactive input', async () => {
  const pending = Promise.withResolvers<validation.AddDirectoryResult>()
  using validate = spyOn(validation, 'validateDirectoryForWorkspace').mockReturnValue(pending.promise)
  using input = spyOn(inputs, 'default')
  await using view = command()
  await view.screen('Enter the path to the directory')
  const submission = input.mock.calls.at(-1)![0].onSubmit?.(workspace)
  expect(validate).toHaveBeenCalledTimes(1)
  view.stdin.write('\x1b')
  expect(await view.output()).toContain('Did not add a working directory.')
  pending.resolve({ resultType: 'success', absolutePath: workspace })
  await submission
  view.expectNoGrant()
})

test.each(['3', '\x1b'])('/add-dir with an argument honours rejection or cancellation (%j)', async key => {
  await using view = command(workspace)
  await view.screen('Yes, for this session')
  view.expectNoGrant()
  view.stdin.write(key)
  expect(await view.output()).toContain('Did not add ' + workspace)
  view.expectNoGrant()
})

test.each([
  ['failed', 'retry'],
  ['failed', 'session'],
  ['exception', 'cancel'],
] as const)('/add-dir keeps the path after a %s save until an explicit %s', async (failure, choice) => {
  const attempted = Promise.withResolvers<void>()
  const save = spyOn(permissions, 'persistPermissionUpdate').mockImplementationOnce(() => {
    attempted.resolve()
    if (failure === 'exception') throw new Error('fixture write failure')
    return 'failed'
  }).mockReturnValue('unchanged')
  await using view = command(workspace + '/')
  await view.screen('Yes, and remember this directory')
  view.stdin.write('2')
  await attempted.promise
  const update: PermissionUpdate = { type: 'addDirectories', directories: [workspace], destination: 'localSettings' }
  expect(save.mock.calls).toEqual([[update]])
  expect([...view.directories().values()]).toEqual([])
  expect(bootstrap.setAdditionalDirectoriesForClaudeMd).not.toHaveBeenCalled()
  expect(SandboxManager.refreshConfig).not.toHaveBeenCalled()
  const error = await view.screen('Failed to save directory')
  expect(error).toContain(workspace)
  expect(error).toContain('Press 2 to try again')
  expect(error).not.toContain('saved to local settings')

  if (choice === 'cancel') {
    view.stdin.write('\x1b')
    expect(await view.output()).toContain('Did not add ' + workspace)
    expect(view.directories().size).toBe(0)
    expect(save).toHaveBeenCalledTimes(1)
    expect(bootstrap.setAdditionalDirectoriesForClaudeMd).not.toHaveBeenCalled()
    expect(SandboxManager.refreshConfig).not.toHaveBeenCalled()
    return
  }
  view.stdin.write(choice === 'retry' ? '2' : '1')
  const message = await view.output()
  expect(message).toContain(choice === 'retry' ? 'saved to local settings' : 'for this session')
  expect(save.mock.calls).toEqual(choice === 'retry' ? [[update], [update]] : [[update]])
  const source = choice === 'retry' ? 'localSettings' : 'session'
  expect([...view.directories().values()]).toEqual([{ path: workspace, source }])
  expect(bootstrap.setAdditionalDirectoriesForClaudeMd).toHaveBeenCalledTimes(1)
  expect(bootstrap.setAdditionalDirectoriesForClaudeMd).toHaveBeenCalledWith([workspace])
  expect(SandboxManager.refreshConfig).toHaveBeenCalledTimes(1)
})

test.each(['input', 'session', 'remember'])('/add-dir applies only the chosen scope for %s', async choice => {
  using input = spyOn(inputs, 'default')
  const path = workspace + '/'
  await using view = command(choice === 'input' ? '' : path)
  await view.screen(choice === 'input' ? 'Enter the path to the directory' : 'Yes, and remember this directory')
  view.expectNoGrant()
  if (choice === 'input') await input.mock.calls.at(-1)![0].onSubmit?.(path)
  else view.stdin.write(choice === 'remember' ? '2' : '1')
  const message = await view.output()
  const source = choice === 'remember' ? 'localSettings' : 'session'
  expect([...view.directories().values()]).toEqual([{ path: workspace, source }])
  expect(bootstrap.setAdditionalDirectoriesForClaudeMd).toHaveBeenCalledWith([workspace])
  expect(SandboxManager.refreshConfig).toHaveBeenCalledTimes(1)
  if (choice === 'remember') {
    expect(message).toContain('saved to local settings')
    expect(permissions.persistPermissionUpdate).toHaveBeenCalledTimes(1)
    expect(permissions.persistPermissionUpdate).toHaveBeenCalledWith({
      type: 'addDirectories', directories: [workspace], destination: 'localSettings',
    })
  } else {
    expect(message).toContain('for this session')
    expect(permissions.persistPermissionUpdate).not.toHaveBeenCalled()
  }
})
