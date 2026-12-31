import '../../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as validation from '../../commands/add-dir/validation.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as analytics from '../../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as explainer from '../../utils/permissions/permissionExplainer.js'
import * as updates from '../../utils/permissions/PermissionUpdate.js'
import * as completions from '../../utils/suggestions/directoryCompletion.js'
import * as inputs from '../TextInput.js'
import { PermissionExplainerContent, usePermissionExplainerUI } from './PermissionExplanation.js'
import { AddWorkspaceDirectory } from './rules/AddWorkspaceDirectory.js'
import { PermissionRuleList } from './rules/PermissionRuleList.js'

const down = '\x1b[B'
const right = '\x1b[C'
const escape = '\x1b'
const enter = '\r'
const noop = () => {}

function panel(node: React.ReactElement) {
  const store = createStore(getDefaultAppState())
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 48, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).replace(/\s+/g, ' ').trim()
    if (text) frame = text
  })
  const app = renderSync(
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>,
    { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false },
  )
  return {
    store,
    async screen(label: string) {
      const deadline = Date.now() + 1500
      while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(5)
      expect(frame).toContain(label)
      return frame
    },
    async press(...keys: string[]) {
      for (const key of keys) {
        reconciler.flushSyncWork()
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

test('Ctrl+E hides and reopens a pending explanation without starting a second request', async () => {
  using enabled = spyOn(explainer, 'isPermissionExplainerEnabled').mockReturnValue(true)
  using log = spyOn(analytics, 'logEvent').mockImplementation(noop)
  const pending = Promise.withResolvers<explainer.PermissionExplanation | null>()
  using request = spyOn(explainer, 'generatePermissionExplanation').mockReturnValue(pending.promise)
  let state!: ReturnType<typeof usePermissionExplainerUI>
  function Probe() {
    state = usePermissionExplainerUI({ toolName: 'Bash', toolInput: { command: 'fixture' } })
    return <PermissionExplainerContent visible={state.visible} promise={state.promise} />
  }
  await using view = panel(<Probe />)
  expect(state.promise).toBeNull()
  expect(request).not.toHaveBeenCalled()
  await view.press('\x05')
  await view.screen('Loading explanation')
  const first = state.promise
  await view.press('\x05')
  expect(state.visible).toBe(false)
  await view.press('\x05')
  expect(state.visible).toBe(true)
  expect(state.promise).toBe(first)
  expect(request).toHaveBeenCalledTimes(1)
  pending.reject(new Error('offline'))
  await view.screen('Explanation unavailable')
})

test('switching empty Allow, Ask and Deny tabs keeps the edited rule scoped until cancelled', async () => {
  using save = spyOn(updates, 'persistPermissionUpdate').mockImplementation(noop)
  const exit = mock()
  await using view = panel(<PermissionRuleList initialTab="allow" onExit={exit} />)
  await view.screen("won't ask before using allowed tools")
  await view.press(right)
  await view.screen('always ask for confirmation')
  await view.press(right)
  await view.screen('always reject requests')
  await view.press(down, enter)
  await view.screen('Add deny permission rule')
  await view.press(' ', enter)
  await view.screen('Enter to submit')
  await view.press('R', 'e', 'a', 'd', enter)
  const confirm = await view.screen('Where should this rule be saved?')
  expect(confirm).toContain('Add deny permission rule')
  expect(confirm).toContain('Read')
  await view.press(escape)
  await view.screen('Add a new rule')
  expect(save).not.toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
})

test('cancelling a workspace addition discards a validation that finishes in the rules list', async () => {
  const pending = Promise.withResolvers<validation.AddDirectoryResult>()
  using validate = spyOn(validation, 'validateDirectoryForWorkspace').mockReturnValue(pending.promise)
  using save = spyOn(updates, 'persistPermissionUpdate').mockImplementation(noop)
  using input = spyOn(inputs, 'default')
  await using view = panel(<PermissionRuleList initialTab="deny" onExit={mock()} />)
  await view.screen('always reject requests')
  await view.press(right)
  await view.screen('Original working directory')
  await view.press(down)
  await view.screen('↑↓ navigate')
  await view.press(enter)
  await view.screen('Enter the path to the directory')
  const result = input.mock.calls.at(-1)![0].onSubmit?.('/fixture/pending')
  expect(validate).toHaveBeenCalledTimes(1)
  await view.press(escape)
  await view.screen('Permissions:')
  pending.resolve({ resultType: 'success', absolutePath: '/fixture/pending' })
  await result
  expect(view.store.getState().toolPermissionContext.additionalWorkingDirectories.size).toBe(0)
  expect(save).not.toHaveBeenCalled()
})

test('empty and malformed paths report validation errors without granting access', async () => {
  using input = spyOn(inputs, 'default')
  const add = mock()
  await using view = panel(
    <AddWorkspaceDirectory onAddDirectory={add} onCancel={mock()} permissionContext={getDefaultAppState().toolPermissionContext} />,
  )
  await view.screen('Enter the path to the directory')
  await input.mock.calls.at(-1)![0].onSubmit?.('')
  await view.screen('Please provide a directory path.')
  await input.mock.calls.at(-1)![0].onSubmit?.('/fixture/bad\0path')
  await view.screen('Path contains null bytes')
  expect(add).not.toHaveBeenCalled()
})

test('a late directory validation cannot override an invalid replacement or a new submission', async () => {
  const pending = Promise.withResolvers<validation.AddDirectoryResult>()
  using validate = spyOn(validation, 'validateDirectoryForWorkspace')
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ resultType: 'notADirectory', directoryPath: '/fixture/file', absolutePath: '/fixture/file' })
    .mockResolvedValueOnce({ resultType: 'success', absolutePath: '/fixture/new' })
  using suggestions = spyOn(completions, 'getDirectoryCompletions').mockResolvedValue([])
  using input = spyOn(inputs, 'default')
  const add = mock()
  await using view = panel(
    <AddWorkspaceDirectory onAddDirectory={add} onCancel={mock()} permissionContext={getDefaultAppState().toolPermissionContext} />,
  )
  await view.screen('Enter the path to the directory')
  const field = () => input.mock.calls.at(-1)![0]
  const old = field().onSubmit?.('/fixture/old')
  reconciler.flushSyncFromReconciler(() => field().onChange('/fixture/file'))
  await field().onSubmit?.('/fixture/file')
  await view.screen('is not a directory')
  pending.resolve({ resultType: 'success', absolutePath: '/fixture/old' })
  await old
  expect(add).not.toHaveBeenCalled()
  reconciler.flushSyncFromReconciler(() => field().onChange('/fixture/new'))
  await field().onSubmit?.('/fixture/new')
  expect(add.mock.calls).toEqual([['/fixture/new', false]])
})

test.each(['clear', 'cancel'])('pending directory access ends immediately on %s before unmount', async action => {
  const pending = Promise.withResolvers<validation.AddDirectoryResult>()
  const cancelled = Promise.withResolvers<void>()
  using validate = spyOn(validation, 'validateDirectoryForWorkspace').mockReturnValue(pending.promise)
  using suggestions = spyOn(completions, 'getDirectoryCompletions').mockResolvedValue([])
  using input = spyOn(inputs, 'default')
  const add = mock()
  await using view = panel(
    <AddWorkspaceDirectory onAddDirectory={add} onCancel={cancelled.resolve} permissionContext={getDefaultAppState().toolPermissionContext} />,
  )
  await view.screen('Enter the path to the directory')
  const field = () => input.mock.calls.at(-1)![0]
  reconciler.flushSyncFromReconciler(() => field().onChange('/fixture/old'))
  const old = field().onSubmit?.(field().value)
  expect(validate).toHaveBeenCalledTimes(1)
  if (action === 'clear') {
    reconciler.flushSyncFromReconciler(() => field().onChange(''))
  } else {
    await view.press(escape)
    await cancelled.promise
  }
  pending.resolve({ resultType: 'success', absolutePath: '/fixture/old' })
  await old
  expect(add).not.toHaveBeenCalled()
})

test('Tab completes the current directory even if an older suggestion arrives last', async () => {
  const started = Promise.withResolvers<void>()
  const old = Promise.withResolvers<Awaited<ReturnType<typeof completions.getDirectoryCompletions>>>()
  using suggestions = spyOn(completions, 'getDirectoryCompletions')
    .mockImplementationOnce(() => {
      started.resolve()
      return old.promise
    })
    .mockResolvedValue([{ id: '/fixture/new', displayText: 'new/' }])
  using input = spyOn(inputs, 'default')
  await using view = panel(
    <AddWorkspaceDirectory onAddDirectory={mock()} onCancel={mock()} permissionContext={getDefaultAppState().toolPermissionContext} />,
  )
  await view.screen('Enter the path to the directory')
  const field = () => input.mock.calls.at(-1)![0]
  reconciler.flushSyncFromReconciler(() => field().onChange('/fixture/o'))
  await started.promise
  reconciler.flushSyncFromReconciler(() => field().onChange('/fixture/n'))
  await view.screen('new/')
  old.resolve([{ id: '/fixture/old', displayText: 'old/' }])
  await setImmediate()
  await view.press('\t')
  await view.screen('/fixture/new/')
  expect(field().value).toBe('/fixture/new/')
})

test.each(['1', '2', '3'])('prevalidated path keeps session, remember and refusal distinct for choice %s', async key => {
  const add = mock()
  const cancel = mock()
  const path = '/fixture/checked'
  await using view = panel(
    <AddWorkspaceDirectory directoryPath={path} onAddDirectory={add} onCancel={cancel}
      permissionContext={getDefaultAppState().toolPermissionContext} />,
  )
  await view.screen('Yes, and remember this directory')
  await view.press(key)
  expect(add.mock.calls).toEqual(key === '3' ? [] : [[path, key === '2']])
  expect(cancel).toHaveBeenCalledTimes(key === '3' ? 1 : 0)
})
