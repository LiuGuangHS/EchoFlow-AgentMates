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
import type { PermissionRuleSource } from '../../utils/permissions/PermissionRule.js'
import * as permissions from '../../utils/permissions/permissions.js'
import * as loader from '../../utils/permissions/permissionsLoader.js'
import * as updates from '../../utils/permissions/PermissionUpdate.js'
import type { PermissionUpdate } from '../../utils/permissions/PermissionUpdateSchema.js'
import * as settings from '../../utils/settings/settings.js'
import { withTimeout } from '../../utils/sleep.js'
import * as completions from '../../utils/suggestions/directoryCompletion.js'
import * as select from '../CustomSelect/select.js'
import * as inputs from '../TextInput.js'
import { PermissionExplainerContent, usePermissionExplainerUI } from './PermissionExplanation.js'
import { AddWorkspaceDirectory } from './rules/AddWorkspaceDirectory.js'
import * as workspace from './rules/AddWorkspaceDirectory.js'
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

function rulesPanel(initialTab: React.ComponentProps<typeof PermissionRuleList>['initialTab']) {
  const closed = Promise.withResolvers<string | undefined>()
  const exit = mock<React.ComponentProps<typeof PermissionRuleList>['onExit']>(message => closed.resolve(message))
  const view = panel(<PermissionRuleList initialTab={initialTab} onExit={exit} />)
  return {
    ...view,
    exit,
    async close() {
      await view.press(escape)
      return withTimeout(closed.promise, 1500, 'Permissions list did not close')
    },
  }
}

test.each(['arrows', 'number'])('a failed rule write keeps the draft and the destination selected by %s until retry', async selection => {
  using writer = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: new Error('fixture write failed') })
  using save = spyOn(updates, 'persistPermissionUpdate')
  await using view = rulesPanel('ask')
  const initial = view.store.getState().toolPermissionContext
  await view.screen('always ask for confirmation')
  await view.press('\x1b[D')
  await view.screen("won't ask before using allowed tools")
  await view.press(down)
  await view.screen('↑↓ navigate')
  await view.press(enter)
  await view.screen('Add allow permission rule')
  await view.press('R', 'e', 'a', 'd', enter)
  await view.screen('Where should this rule be saved?')
  if (selection === 'number') await view.press('2')
  else await view.press(down, enter)
  const update: PermissionUpdate = {
    type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'projectSettings',
  }
  expect(save.mock.calls).toEqual([[update]])
  expect(writer).toHaveBeenCalledTimes(1)
  expect(view.store.getState().toolPermissionContext).toBe(initial)
  const error = await view.screen('Failed to save permission')
  expect(error).toContain('Read')
  expect(error).toContain('try again')
  expect(view.exit).not.toHaveBeenCalled()
  save.mockImplementation(() => {
    // A settings listener can publish a newer restriction before the UI
    // consumes the receipt.
    view.store.setState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Write'] },
      },
    }))
    return 'saved'
  })
  await view.press(enter)
  await view.screen('Add a new rule')
  expect(save.mock.calls).toEqual([[update], [update]])
  expect(view.store.getState().toolPermissionContext.alwaysAllowRules).toEqual({ projectSettings: ['Read'] })
  expect(view.store.getState().toolPermissionContext.alwaysDenyRules.session).toEqual(['Write'])
  expect(Bun.stripANSI(await view.close() ?? '')).toBe('Added allow rule Read')
  expect(view.exit).toHaveBeenCalledTimes(1)
})

test('cancelling a rule without a settings receipt leaves the permissions summary empty', async () => {
  using save = spyOn(updates, 'persistPermissionUpdate').mockImplementation(noop)
  using menus = spyOn(select, 'Select')
  await using view = rulesPanel('allow')
  const initial = view.store.getState().toolPermissionContext
  await view.screen("won't ask before using allowed tools")
  await view.press(right)
  await view.screen('always ask for confirmation')
  await view.press(down)
  await view.screen('↑↓ navigate')
  await view.press(enter)
  await view.screen('Add ask permission rule')
  await view.press('R', 'e', 'a', 'd', enter)
  await view.screen('Where should this rule be saved?')
  await view.press('3')
  expect(save).toHaveBeenCalledTimes(1)
  expect(view.store.getState().toolPermissionContext).toBe(initial)
  await view.screen('Failed to save permission')
  const retry = menus.mock.calls.at(-1)?.[0].onChange
  if (!retry) throw new Error('Missing save selection')
  await view.press(escape)
  await view.screen('Add a new rule')
  save.mockReturnValue('saved')
  retry('userSettings')
  expect(save).toHaveBeenCalledTimes(1)
  expect(view.store.getState().toolPermissionContext).toBe(initial)
  await view.close()
  expect(view.exit.mock.calls).toEqual([['Permissions dialog dismissed', { display: 'system' }]])
})

function deletionPanel(source: PermissionRuleSource) {
  const view = rulesPanel('deny')
  view.store.setState(state => ({
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysDenyRules: { [source]: ['Read', 'Write'] },
    },
  }))
  return {
    ...view,
    async openRule(name: 'Read' | 'Write') {
      await view.screen('↓ return')
      await view.press(down)
      await view.screen('↑↓ navigate')
      await view.press(down)
      if (name === 'Write') await view.press(down)
      await view.press(enter)
      const details = await view.screen('From ')
      expect(details).toContain(name)
      return details
    },
  }
}

test.each(['policySettings', 'flagSettings', 'command'] as const)('permission deletion is unavailable for %s', async source => {
  using remove = spyOn(permissions, 'deletePermissionRule')
  await using view = deletionPanel(source)
  const details = await view.openRule('Read')
  expect(details).toContain('Rule details')
  expect(details).toContain('cannot be modified')
  expect(details).not.toContain('Delete denied tool?')
  await view.press(escape)
  await view.screen('Add a new rule')
  await view.close()
  expect(remove).not.toHaveBeenCalled()
  expect(view.exit.mock.calls).toEqual([['Permissions dialog dismissed', { display: 'system' }]])
})

test('permission deletion keeps a failed write visible and reports only a successful retry', async () => {
  using persist = spyOn(loader, 'deletePermissionRuleFromSettings').mockReturnValue(false)
  await using view = deletionPanel('userSettings')
  const initial = view.store.getState().toolPermissionContext
  await view.openRule('Read')
  await view.press(enter)
  expect(persist).toHaveBeenCalledTimes(1)
  expect(view.store.getState().toolPermissionContext).toBe(initial)
  expect(await view.screen('Failed to delete permission rule')).toContain('Read')
  expect(view.exit).not.toHaveBeenCalled()
  persist.mockReturnValue(true)
  await view.press(enter)
  await view.screen('Add a new rule')
  expect(view.store.getState().toolPermissionContext.alwaysDenyRules.userSettings).toEqual(['Write'])
  expect(persist).toHaveBeenCalledTimes(2)
  const receipt = await view.close()
  expect(view.exit).toHaveBeenCalledTimes(1)
  expect(Bun.stripANSI(receipt ?? '')).toBe('Deleted deny rule Read')
})

test('permission deletion waits for success and keeps newer session settings', async () => {
  const pending = Promise.withResolvers<void>()
  const remove = permissions.deletePermissionRule
  using delayed = spyOn(permissions, 'deletePermissionRule').mockImplementation(async request => {
    await pending.promise
    await remove(request)
  })
  await using view = deletionPanel('session')
  await view.openRule('Read')
  await view.press(enter)
  expect(delayed).toHaveBeenCalledTimes(1)
  view.store.setState(state => ({
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysAskRules: { session: ['Edit'] },
    },
  }))
  await view.screen('Deleting permission rule')
  expect(view.store.getState().toolPermissionContext.alwaysDenyRules.session).toEqual(['Read', 'Write'])
  pending.resolve()
  await view.screen('Add a new rule')
  const context = view.store.getState().toolPermissionContext
  expect(context.alwaysDenyRules.session).toEqual(['Write'])
  expect(context.alwaysAskRules.session).toEqual(['Edit'])
  expect(Bun.stripANSI(await view.close() ?? '')).toBe('Deleted deny rule Read')
  expect(view.exit).toHaveBeenCalledTimes(1)
})

test.each(['success', 'failure'])('permission deletion ignores a cancelled prompt’s late %s and repeated choice', async outcome => {
  const pending = Promise.withResolvers<void>()
  using remove = spyOn(permissions, 'deletePermissionRule').mockReturnValue(pending.promise)
  using menus = spyOn(select, 'Select')
  await using view = deletionPanel('session')
  const initial = view.store.getState().toolPermissionContext
  await view.openRule('Read')
  const menu = menus.mock.calls.at(-1)?.[0]
  if (!menu?.onChange || !menu.options.some(option => option.value === 'yes')) {
    throw new Error('Missing delete confirmation')
  }
  const response = menu.onChange('yes')
  menu.onChange('yes')
  expect(remove).toHaveBeenCalledTimes(1)
  await view.press(escape)
  await view.openRule('Write')
  menu.onChange('yes')
  menu.onCancel?.()
  expect(remove).toHaveBeenCalledTimes(1)
  if (outcome === 'success') {
    const request = remove.mock.calls[0]?.[0]
    if (!request) throw new Error('Missing deletion request')
    request.setToolPermissionContext({ ...initial, alwaysDenyRules: { session: ['Write'] } })
    pending.resolve()
  } else {
    pending.reject(new Error('late failure'))
  }
  await response
  await setImmediate()
  expect(view.store.getState().toolPermissionContext).toBe(initial)
  const details = await view.screen('Delete denied tool?')
  expect(details).toContain('Write')
  expect(details).not.toContain('Failed to delete')
  await view.press(escape)
  await view.screen('Add a new rule')
  await view.close()
  expect(view.exit.mock.calls).toEqual([['Permissions dialog dismissed', { display: 'system' }]])
})

test.each(['session', 'remember'])('workspace addition commits only the selected %s scope after confirmation', async choice => {
  const path = '/fixture/checked'
  using save = spyOn(updates, 'persistPermissionUpdate').mockReturnValue('failed')
  using directory = spyOn(workspace, 'AddWorkspaceDirectory')
  using input = spyOn(inputs, 'default')
  using validate = spyOn(validation, 'validateDirectoryForWorkspace').mockResolvedValue({ resultType: 'success', absolutePath: path })
  await using view = rulesPanel('deny')
  const initial = view.store.getState().toolPermissionContext
  await view.screen('always reject requests')
  await view.press(right)
  await view.screen('Original working directory')
  await view.press(down)
  await view.screen('↑↓ navigate')
  await view.press(enter)
  await view.screen('Enter the path to the directory')
  if (choice === 'session') {
    const field = input.mock.calls.at(-1)?.[0]
    if (!field?.onSubmit) throw new Error('Missing workspace input')
    await field.onSubmit(path)
    expect(validate).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()
  } else {
    // Free text currently requests session access. Exercise the parent's
    // remember callback separately with an already validated path.
    const prompt = directory.mock.calls.at(-1)?.[0]
    if (!prompt) throw new Error('Missing workspace prompt')
    prompt.onAddDirectory(path, true)
    expect(save.mock.calls).toEqual([[{ type: 'addDirectories', directories: [path], destination: 'localSettings' }]])
    expect(view.store.getState().toolPermissionContext).toBe(initial)
    expect(view.exit).not.toHaveBeenCalled()
    const error = await view.screen('Failed to save directory')
    expect(error).toContain(path)
    expect(error).toContain('try again')
    save.mockReturnValue('unchanged')
    await view.press('2')
    await view.screen('always reject requests')
    prompt.onAddDirectory(path, true)
    expect(save).toHaveBeenCalledTimes(2)
  }
  await view.screen('always reject requests')
  const source = choice === 'session' ? 'session' : 'localSettings'
  expect([...view.store.getState().toolPermissionContext.additionalWorkingDirectories.values()]).toEqual([{ path, source }])
  const receipt = Bun.stripANSI(await view.close() ?? '')
  expect(view.exit).toHaveBeenCalledTimes(1)
  expect(receipt).toBe('Added directory ' + path + ' to workspace' +
    (choice === 'session' ? ' for this session' : ' and saved to local settings'))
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
