import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { LegacyRoot } from 'react-reconciler/constants.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import * as state from '../bootstrap/state.js'
import * as select from '../components/CustomSelect/select.js'
import * as dialog from '../components/design-system/Dialog.js'
import * as picker from '../components/ModelPicker.js'
import { Text } from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { createNode, type DOMNode } from '../ink/dom.js'
import { FocusManager } from '../ink/focus.js'
import reconciler from '../ink/reconciler.js'
import * as growthbook from '../services/analytics/growthbook.js'
import * as analytics from '../services/analytics/index.js'
import { EMPTY_USAGE } from '../services/api/emptyUsage.js'
import * as limits from '../services/claudeAiLimitsHook.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { LocalJSXCommandContext, LocalJSXCommandOnDone } from '../types/command.js'
import { asSessionId } from '../types/ids.js'
import * as auth from '../utils/auth.js'
import * as billing from '../utils/billing.js'
import * as config from '../utils/config.js'
import * as fast from '../utils/fastMode.js'
import * as fork from '../utils/forkedAgent.js'
import * as access from '../utils/model/check1mAccess.js'
import * as models from '../utils/model/model.js'
import * as allowlist from '../utils/model/modelAllowlist.js'
import * as validation from '../utils/model/validateModel.js'
import * as storage from '../utils/sessionStorage.js'
import * as settings from '../utils/settings/settings.js'
import * as sideQuestion from '../utils/sideQuestion.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import { call as btw } from './btw/btw.js'
import * as extra from './extra-usage/extra-usage.js'
import { extraUsage } from './extra-usage/index.js'
import { call as model } from './model/model.js'
import { call as rateLimit } from './rate-limit-options/rate-limit-options.js'
import { call as tag } from './tag/tag.js'
import upgrade from './upgrade/index.js'
import * as upgradeCommand from './upgrade/upgrade.js'

const noop = () => {}

beforeEach(() => {
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
})

afterEach(() => mock.restore())

function readText(node: DOMNode): string {
  return node.nodeName === '#text' ? node.nodeValue : node.childNodes.map(readText).join('')
}

function panel() {
  const state = getDefaultAppState()
  const store = createStore(state)
  const tools = createToolUseContext(state, { isNonInteractiveSession: false })
  const context: LocalJSXCommandContext = {
    ...tools, getAppState: store.getState, setAppState: store.setState,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(), onChangeAPIKey: mock(),
  }
  const done = mock<LocalJSXCommandOnDone>()
  const root = createNode('ink-root')
  root.focusManager = new FocusManager(() => false)
  const fail = (error: unknown) => { throw error }
  const container = reconciler.createContainer(
    root, LegacyRoot, null, false, null, 'command', fail, fail, fail, noop, null,
  )
  function render(element: React.ReactElement | null) {
    reconciler.updateContainerSync(element, container, null, noop)
    reconciler.flushSyncWork()
    reconciler.flushPassiveEffects()
  }
  function show(node: React.ReactNode) {
    render(<AppStoreContext.Provider value={store}>
      <TerminalSizeContext.Provider value={{ columns: 100, rows: 32 }}>{node}</TerminalSizeContext.Provider>
    </AppStoreContext.Provider>)
  }
  return { store, context, done, show, text: () => readText(root), [Symbol.dispose]: () => render(null) }
}

async function flush() {
  await setImmediate()
  reconciler.flushSyncWork()
  reconciler.flushPassiveEffects()
}

test('/btw handles empty input, empty answers and failures, then shows the next answer', async () => {
  using view = panel()
  const save = spyOn(config, 'saveGlobalConfig').mockImplementation(noop)
  spyOn(fork, 'getLastCacheSafeParams').mockReturnValue({
    systemPrompt: asSystemPrompt([]), systemContext: {}, userContext: {},
    toolUseContext: view.context, forkContextMessages: [],
  })
  const ask = spyOn(sideQuestion, 'runSideQuestion')
    .mockResolvedValueOnce({ response: '', usage: EMPTY_USAGE })
    .mockRejectedValueOnce(new Error('fixture failure'))
    .mockResolvedValue({ response: 'new answer', usage: EMPTY_USAGE })
  expect(await btw(view.done, view.context, '  ')).toBeNull()
  expect(view.done).toHaveBeenCalledWith('Usage: /btw <your question>', { display: 'system' })
  expect(save).not.toHaveBeenCalled()
  for (const [question, expected] of [
    ['one', 'No response received'], ['two', 'fixture failure'], ['three', 'new answer'],
  ] as const) {
    view.show(await btw(view.done, view.context, question))
    await flush()
    expect(view.text()).toContain(expected)
  }
  expect(view.text()).not.toContain('fixture failure')
  view.show(null)
  expect(ask.mock.calls.map(([params]) => params.signal?.aborted)).toEqual([true, true, true])
})

function mockModels() {
  spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(true)
  spyOn(allowlist, 'isModelAllowed').mockReturnValue(true)
  spyOn(access, 'checkOpus1mAccess').mockReturnValue(false)
  spyOn(access, 'checkSonnet1mAccess').mockReturnValue(false)
  spyOn(models, 'isOpus1mMergeEnabled').mockReturnValue(false)
  spyOn(models, 'renderDefaultModelSetting').mockImplementation(name => name)
  spyOn(fast, 'isFastModeEnabled').mockReturnValue(true)
  spyOn(fast, 'isFastModeSupportedByModel').mockImplementation(name => name === 'opus')
  spyOn(fast, 'isFastModeAvailable').mockReturnValue(true)
  spyOn(fast, 'clearFastModeCooldown').mockImplementation(noop)
  spyOn(validation, 'validateModel').mockResolvedValue({ valid: false })
  return spyOn(picker, 'ModelPicker').mockReturnValue(null)
}

for (const mode of ['menu', 'inline']) {
  for (const [target, available, suffix] of [
    ['opus', true, 'Fast mode ON · Billed as extra usage'],
    ['opus', false, ''],
    ['sonnet', true, 'Fast mode OFF'],
  ] as const) {
    test(`/model ${mode} switches to ${target} with fast mode available=${available}`, async () => {
      using view = panel()
      const menu = mockModels()
      spyOn(fast, 'isFastModeAvailable').mockReturnValue(available)
      view.store.setState(s => ({ ...s, fastMode: true, mainLoopModelForSession: 'haiku' }))
      view.show(await model(view.done, view.context, mode === 'menu' ? '' : target))
      if (mode === 'menu') menu.mock.calls[0]![0].onSelect(target)
      expect(view.store.getState()).toMatchObject({
        mainLoopModel: target, mainLoopModelForSession: null, fastMode: target === 'opus',
      })
      expect(view.done.mock.calls).toHaveLength(1)
      expect(Bun.stripANSI(view.done.mock.calls[0]![0]!)).toBe('Set model to ' + target + (suffix ? ' · ' + suffix : ''))
    })
  }
}

test('/model cancel and denied selections preserve the current session override', async () => {
  using view = panel()
  const menu = mockModels()
  view.store.setState(s => ({ ...s, mainLoopModel: 'sonnet', mainLoopModelForSession: 'haiku' }))
  const original = view.store.getState()
  view.show(await model(view.done, view.context, ''))
  menu.mock.calls[0]![0].onCancel()
  expect(view.done).toHaveBeenCalledWith(expect.stringContaining('Kept model as'), { display: 'system' })
  spyOn(allowlist, 'isModelAllowed').mockReturnValue(false)
  view.show(await model(view.done, view.context, 'restricted'))
  expect(view.done).toHaveBeenCalledWith(expect.stringContaining('organization restricts'), { display: 'system' })
  expect(validation.validateModel).not.toHaveBeenCalled()
  expect(view.store.getState()).toBe(original)
})

test.each(['success', 'error'])('/model ignores late validation %s after switching to a new model', async outcome => {
  using view = panel()
  mockModels()
  const pending = Promise.withResolvers<{ valid: boolean }>()
  spyOn(validation, 'validateModel').mockReturnValue(pending.promise)
  const previous = mock<LocalJSXCommandOnDone>()
  view.show(await model(previous, view.context, 'custom'))
  view.show(await model(view.done, view.context, 'sonnet'))
  if (outcome === 'success') pending.resolve({ valid: true })
  else pending.reject(new Error('stale validation'))
  await flush()
  expect(view.store.getState().mainLoopModel).toBe('sonnet')
  expect(previous).not.toHaveBeenCalled()
  expect(view.done).toHaveBeenCalledTimes(1)
})

test('/model respects a fast mode change during validation without validating twice', async () => {
  using view = panel()
  mockModels()
  const pending = Promise.withResolvers<{ valid: boolean }>()
  const validate = spyOn(validation, 'validateModel').mockReturnValue(pending.promise)
  view.show(await model(view.done, view.context, 'custom'))
  view.store.setState(s => ({ ...s, fastMode: true }))
  pending.resolve({ valid: true })
  await flush()
  expect(validate).toHaveBeenCalledTimes(1)
  expect(view.store.getState()).toMatchObject({ mainLoopModel: 'custom', fastMode: false })
  expect(view.done).toHaveBeenCalledWith(expect.stringContaining('Fast mode OFF'))
})

function captureMenu() {
  spyOn(dialog, 'Dialog').mockImplementation(({ children }) => <>{children}</>)
  const menu = spyOn(select, 'Select').mockReturnValue(<></>)
  return (value: string) => {
    const { options, onChange } = menu.mock.calls.at(-1)![0]
    expect(options.map(option => option.value)).toContain(value)
    onChange!(value)
  }
}

test('/tag keeps the tag on cancel and clears it only after confirmation, then allows re-adding it', async () => {
  using view = panel()
  const choose = captureMenu()
  const id = '12345678-1111-4222-8333-123456789abc'
  spyOn(state, 'getSessionId').mockReturnValue(asSessionId(id))
  spyOn(storage, 'getTranscriptPath').mockReturnValue('/fixture/session.jsonl')
  const current = spyOn(storage, 'getCurrentSessionTag').mockReturnValue('release')
  const save = spyOn(storage, 'saveTag').mockResolvedValue(undefined)
  view.show(await tag(view.done, view.context, ' release '))
  await flush()
  choose('no')
  expect(save).not.toHaveBeenCalled()
  expect(view.done).toHaveBeenCalledWith(expect.stringContaining('Kept tag'), { display: 'system' })
  view.show(null)
  view.show(await tag(view.done, view.context, 'release'))
  await flush()
  choose('yes')
  await flush()
  expect(view.done).toHaveBeenCalledWith(expect.stringContaining('Removed tag'), { display: 'system' })
  view.show(null)
  current.mockReturnValue('')
  view.show(await tag(view.done, view.context, 'release'))
  await flush()
  expect(save.mock.calls).toEqual([[id, '', '/fixture/session.jsonl'], [id, 'release', '/fixture/session.jsonl']])
})

test('/rate-limit-options exits on cancel and forwards both JSX and immediate subcommand results', async () => {
  using view = panel()
  const choose = captureMenu()
  spyOn(auth, 'getSubscriptionType').mockReturnValue('pro')
  spyOn(auth, 'getRateLimitTier').mockReturnValue(null)
  spyOn(auth, 'getOauthAccountInfo').mockReturnValue(undefined)
  spyOn(billing, 'hasClaudeAiBillingAccess').mockReturnValue(true)
  spyOn(limits, 'useClaudeAiLimits').mockReturnValue({ status: 'rejected', unifiedRateLimitFallbackAvailable: false })
  spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockImplementation((_, fallback) => fallback)
  spyOn(extraUsage, 'isEnabled').mockReturnValue(true)
  spyOn(upgrade, 'isEnabled').mockReturnValue(true)
  const open = spyOn(upgradeCommand, 'call').mockResolvedValue(<Text>Upgrade fixture</Text>)
  const finish = spyOn(extra, 'call').mockImplementation(async done => {
    done('Usage fixture')
    return null
  })
  view.show(await rateLimit(view.done, view.context))
  choose('cancel')
  expect(view.done.mock.calls).toEqual([[undefined, { display: 'skip' }]])
  expect(open).not.toHaveBeenCalled()
  expect(finish).not.toHaveBeenCalled()
  view.show(null)
  view.show(await rateLimit(view.done, view.context))
  choose('upgrade')
  await flush()
  expect(view.text()).toBe('Upgrade fixture')
  open.mock.calls[0]![0]('Upgrade closed')
  view.show(null)
  view.show(await rateLimit(view.done, view.context))
  choose('extra-usage')
  await flush()
  expect(view.done.mock.calls).toEqual([[undefined, { display: 'skip' }], ['Upgrade closed'], ['Usage fixture']])
  expect(view.text()).not.toContain('Upgrade fixture')
})
