import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as bootstrap from '../bootstrap/state.js'
import * as envLess from '../bridge/envLessBridgeConfig.js'
import * as attachments from '../bridge/inboundAttachments.js'
import * as bridge from '../bridge/initReplBridge.js'
import type { ReplBridgeHandle } from '../bridge/replBridge.js'
import * as activeBridge from '../bridge/replBridgeHandle.js'
import * as notifications from '../context/notifications.js'
import type { SDKUserMessage } from '../entrypoints/agentSdkTypes.js'
import * as suggestions from '../services/PromptSuggestion/promptSuggestion.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { Message } from '../types/message.js'
import * as debug from '../utils/debug.js'
import { getCommandQueue, isSlashCommand, resetCommandQueue } from '../utils/messageQueueManager.js'
import { createUserMessage } from '../utils/messages.js'
import * as storage from '../utils/sessionStorage.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import * as thinking from '../utils/thinking.js'

// Compile only the hook. Give each optional module its own import path so
// Bun's module cache cannot carry a working sanitizer into a missing build.
const compileBridge = feature('BRIDGE_MODE') ? false : true
const supportsKairos = feature('KAIROS') ? true : compileBridge
async function compileHook(variant: string, sanitizerModule?: Record<string, unknown>) {
  const entrypoint = Bun.resolveSync('./useReplBridge.js', import.meta.dir)
  const hookPath = `${entrypoint}.${variant}.js`
  const sanitizerPath = `${hookPath}.sanitizer.js`
  const webhooks = variant !== 'off'
  const build = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    external: ['*'],
    features: ['BRIDGE_MODE', 'KAIROS', 'TRANSCRIPT_CLASSIFIER', ...(webhooks ? ['KAIROS_GITHUB_WEBHOOKS'] : [])],
    plugins: webhooks && variant !== 'stub' ? [{
      name: 'fixture-webhook-sanitizer',
      setup(builder) {
        builder.onResolve({ filter: /\/webhookSanitizer\.js$/ }, () => ({ path: sanitizerPath, external: true }))
      },
    }] : [],
    sourcemap: 'inline',
  })
  const [output] = build.outputs
  if (!build.success || !output) throw new Error(`REPL bridge build failed for ${variant}`)
  const contents = await output.text()
  if (!webhooks) expect(contents).not.toContain('webhookSanitizer.js')
  Bun.plugin({
    name: `repl-bridge-test-${variant}`,
    setup(plugin) {
      plugin.module(hookPath, () => ({ loader: 'js', contents }))
      if (sanitizerModule) plugin.module(sanitizerPath, () => ({ loader: 'object', exports: sanitizerModule }))
    },
  })
  const loaded: typeof import('./useReplBridge.js') = await import(hookPath)
  return loaded.useReplBridge
}
const useReplBridge = compileBridge ? await compileHook('off') : (await import('./useReplBridge.js')).useReplBridge

afterEach(() => {
  resetCommandQueue()
  mock.restore()
})

function mountBridge(kairosEnabled: boolean, replBridgeEnabled = true, useBridge = useReplBridge) {
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(thinking, 'shouldEnableThinkingByDefault').mockReturnValue(false)
  spyOn(suggestions, 'shouldEnablePromptSuggestion').mockReturnValue(false)
  const store = createStore<AppState>({
    ...getDefaultAppState(), kairosEnabled, replBridgeEnabled, replBridgeInitialName: 'fixture',
  })
  const controller = new AbortController()
  const history = [createUserMessage({ content: 'start here' })]
  const started = Promise.withResolvers<bridge.InitBridgeOptions>()
  const pending = Promise.withResolvers<ReplBridgeHandle | null>()
  const init = spyOn(bridge, 'initReplBridge').mockImplementation((options = {}) => {
    started.resolve(options)
    return pending.promise
  })
  const upgrade = spyOn(envLess, 'shouldShowAppUpgradeMessage').mockResolvedValue(true)
  const publish = spyOn(activeBridge, 'setReplBridgeHandle').mockImplementation(() => {})
  const activate = spyOn(bootstrap, 'setReplBridgeActive').mockImplementation(() => {})
  const notify = mock()
  spyOn(notifications, 'useNotifications').mockReturnValue({
    addNotification: notify, removeNotification: mock(),
  })
  const setMessages = mock<React.Dispatch<React.SetStateAction<Message[]>>>()
  function Repl() {
    useBridge(history, setMessages, { current: controller }, [], 'fixture')
    return null
  }
  const view = renderTestTerminal(
    <AppStoreContext.Provider value={store}><Repl /></AppStoreContext.Provider>,
  )
  return {
    view, store, controller, history, pending, init, upgrade, publish, activate, notify, setMessages,
    options: () => withTimeout(started.promise, 2000, 'REPL bridge did not initialize'),
  }
}

function bridgeHandle(): ReplBridgeHandle {
  return {
    environmentId: 'env',
    bridgeSessionId: 'session_fixture',
    sessionIngressUrl: 'https://bridge.invalid',
    writeMessages: mock(),
    writeSdkMessages: mock(),
    sendControlRequest: mock(),
    sendControlResponse: mock(),
    sendControlCancelRequest: mock(),
    sendResult: mock(),
    teardown: mock(async () => {}),
  }
}

type InboundContent = SDKUserMessage['message']['content']

function user(content: InboundContent): SDKUserMessage {
  return { type: 'user', uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: 'user', content } }
}

function mountInbound(useBridge: typeof useReplBridge) {
  const resolve = spyOn(attachments, 'resolveAndPrepend')
  const record = spyOn(storage, 'recordQueueOperation').mockResolvedValue(undefined)
  const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
  const repl = mountBridge(false, true, useBridge)
  const handle = bridgeHandle()
  repl.pending.resolve(handle)
  return { ...repl, handle, resolve, record, log }
}

function registeredInbound(options: bridge.InitBridgeOptions) {
  if (!options.onInboundMessage) throw new Error('Expected the registered REPL inbound callback')
  return options.onInboundMessage
}

function pauseAttachments(repl: ReturnType<typeof mountInbound>) {
  const resolving = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  repl.resolve.mockImplementationOnce(async (msg, content) => {
    resolving.resolve()
    await release.promise
    const prefix = attachments.extractInboundAttachments(msg).map(file => `@"${file.file_name}" `).join('')
    return attachments.prependPathRefs(content, prefix)
  })
  return { started: withTimeout(resolving.promise, 2000, 'Attachments did not start'), release: release.resolve }
}

const image = {
  type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
} as const
const webhookBody = '<github-webhook-activity>fixture issue</github-webhook-activity>'

test('ordinary inbound strings and blocks retain their UUIDs and bridge queue policy without webhooks', async () => {
  const repl = mountInbound(compileBridge ? useReplBridge : await compileHook('off'))
  await using view = repl.view
  const inbound = registeredInbound(await repl.options())
  await inbound({ type: 'system', subtype: 'status', status: null, uuid: crypto.randomUUID(), session_id: 'fixture' })
  await inbound(user(''))
  await inbound(user([]))
  expect(repl.resolve).not.toHaveBeenCalled()
  expect(repl.record).not.toHaveBeenCalled()
  const prompt = user('/help')
  const blocks = user([image, { type: 'text', text: 'fixture caption' }])
  await inbound(prompt)
  await inbound(blocks)
  expect(repl.resolve).toHaveBeenCalledTimes(2)
  expect(repl.record).toHaveBeenCalledTimes(2)
  const queue = getCommandQueue()
  expect(queue).toEqual([prompt, blocks].map(input => ({
    value: input.message.content, uuid: input.uuid, mode: 'prompt', priority: 'next',
    skipSlashCommands: true, bridgeOrigin: true,
  })))
  const [first] = queue
  if (!first) throw new Error('Missing inbound prompt')
  expect(isSlashCommand(first)).toBe(false)
})

test.each(['stub', 'missing', 'marked', 'incomplete'])(
  'webhook sanitizer (%s) drops inbound strings and blocks before attachments', async variant => {
    const sanitize = mock(() => 'unexpected')
    const modules: Record<string, Record<string, unknown>> = {
      marked: { __stubMissing: true, sanitizeInboundWebhookContent: sanitize },
      incomplete: { sanitizeInboundWebhookContent: 'not callable' },
    }
    const repl = mountInbound(await compileHook(variant, modules[variant]))
    await using view = repl.view
    const inbound = registeredInbound(await repl.options())
    await inbound(user('/help'))
    await inbound(user([image, { type: 'text', text: webhookBody }]))
    expect(sanitize).not.toHaveBeenCalled()
    expect(repl.resolve).not.toHaveBeenCalled()
    expect(repl.record).not.toHaveBeenCalled()
    expect(getCommandQueue()).toEqual([])
    const errors = repl.log.mock.calls.filter(([, options]) => options?.level === 'error')
    expect(errors).toHaveLength(2)
    for (const [message] of errors) {
      expect(message).toContain('webhook sanitizer unavailable')
      expect(message).not.toContain(webhookBody)
      expect(message).not.toContain('/help')
    }
  },
)

test('sanitizer failures and invalid output cannot resolve files, write prompts or expose input in errors', async () => {
  const sanitize = mock<(content: InboundContent) => unknown>(() => 'clean')
  const repl = mountInbound(await compileHook('faults', { sanitizeInboundWebhookContent: sanitize }))
  await using view = repl.view
  const inbound = registeredInbound(await repl.options())
  const failures = [
    () => { throw new Error(webhookBody) },
    () => Promise.reject(new Error(webhookBody)),
    () => undefined,
    () => '',
    () => [],
    () => [{ type: 'text', text: 42 }],
  ]
  for (const fail of failures) {
    sanitize.mockImplementationOnce(fail)
    await inbound(user(webhookBody))
  }
  expect(sanitize).toHaveBeenCalledTimes(failures.length)
  expect(repl.resolve).not.toHaveBeenCalled()
  expect(repl.record).not.toHaveBeenCalled()
  expect(getCommandQueue()).toEqual([])
  expect(JSON.stringify(repl.log.mock.calls)).not.toContain(webhookBody)
  await inbound(user('following message'))
  expect(getCommandQueue()).toMatchObject([{ value: 'clean' }])
})

test('the registered callback sanitizes before resolving attachments and queues only the resolved content', async () => {
  const sanitize = mock((content: InboundContent): InboundContent =>
    typeof content === 'string' ? '/help' : [image, { type: 'text', text: 'clean caption' }],
  )
  const repl = mountInbound(await compileHook('available', { sanitizeInboundWebhookContent: sanitize }))
  await using view = repl.view
  const inbound = registeredInbound(await repl.options())
  const prompt = user(webhookBody)
  const blocks = {
    ...user([image, { type: 'text', text: webhookBody }]),
    file_attachments: [{ file_uuid: 'first', file_name: 'a.txt' }, { file_uuid: 'second', file_name: 'b.txt' }],
  }
  await inbound(prompt)
  const gate = pauseAttachments(repl)
  const pending = inbound(blocks)
  try {
    await gate.started
    expect(sanitize.mock.calls).toEqual([[prompt.message.content], [blocks.message.content]])
    expect(repl.resolve.mock.calls).toEqual([
      [prompt, '/help'], [blocks, [image, { type: 'text', text: 'clean caption' }]],
    ])
    expect(getCommandQueue()).toHaveLength(1)
  } finally {
    gate.release()
    await pending
  }
  const policy = { mode: 'prompt', priority: 'next', skipSlashCommands: true, bridgeOrigin: true } as const
  expect(getCommandQueue()).toEqual([
    { ...policy, uuid: prompt.uuid, value: '/help' },
    { ...policy, uuid: blocks.uuid, value: [image, { type: 'text', text: '@"a.txt" @"b.txt" clean caption' }] },
  ])
  expect(repl.record).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(repl.record.mock.calls)).not.toContain(webhookBody)
})

test('unmount discards a late attachment and ignores subsequent calls to the old inbound callback', async () => {
  const sanitize = mock(() => 'clean')
  const repl = mountInbound(await compileHook('unmount', { sanitizeInboundWebhookContent: sanitize }))
  const gate = pauseAttachments(repl)
  let pending: void | Promise<void> = undefined
  let inbound: NonNullable<bridge.InitBridgeOptions['onInboundMessage']>
  try {
    await using view = repl.view
    inbound = registeredInbound(await repl.options())
    pending = inbound(user(webhookBody))
    await gate.started
  } finally {
    gate.release()
    await pending
  }
  await inbound(user('after teardown'))
  expect(repl.handle.teardown).toHaveBeenCalledTimes(1)
  expect(sanitize).toHaveBeenCalledTimes(1)
  expect(repl.resolve).toHaveBeenCalledTimes(1)
  expect(repl.record).not.toHaveBeenCalled()
  expect(getCommandQueue()).toEqual([])
})

test('a reconnect keeps pending input only for the same bridge session and accepts fresh input', async () => {
  const sanitize = mock((content: InboundContent) => `clean ${content}`)
  const repl = mountInbound(await compileHook('reconnect', { sanitizeInboundWebhookContent: sanitize }))
  await using view = repl.view
  const options = await repl.options()
  const inbound = registeredInbound(options)
  await setImmediate()
  const kept = user('same')
  const dropped = user('old')
  for (const message of [kept, dropped]) {
    const gate = pauseAttachments(repl)
    const pending = inbound(message)
    try {
      await gate.started
      options.onStateChange?.('reconnecting')
      if (message === dropped) repl.handle.bridgeSessionId = 'session_replacement'
      options.onStateChange?.('ready')
    } finally {
      gate.release()
      await pending
    }
  }
  const fresh = user('new')
  await inbound(fresh)
  expect(getCommandQueue()).toMatchObject([
    { uuid: kept.uuid, value: 'clean same' },
    { uuid: fresh.uuid, value: 'clean new' },
  ])
  expect(repl.record).toHaveBeenCalledTimes(2)
})

test('only the active two-way bridge can receive prompts after a failure and mirror restart', async () => {
  const sanitize = mock(() => 'clean')
  const repl = mountInbound(await compileHook('mirror', { sanitizeInboundWebhookContent: sanitize }))
  await using view = repl.view
  const first = await repl.options()
  const stale = registeredInbound(first)
  await setImmediate()
  first.onStateChange?.('failed', 'session ended')
  await stale(user('after failure'))

  async function restart(outboundOnly: boolean) {
    const started = Promise.withResolvers<bridge.InitBridgeOptions>()
    repl.init.mockImplementationOnce(async (options = {}) => {
      started.resolve(options)
      return bridgeHandle()
    })
    repl.store.setState(prev => ({ ...prev, replBridgeOutboundOnly: outboundOnly }))
    return withTimeout(started.promise, 2000, 'Bridge did not restart')
  }
  const mirror = await restart(true)
  expect(mirror.outboundOnly).toBe(true)
  await mirror.onInboundMessage?.(user('outbound only'))
  const fresh = registeredInbound(await restart(false))
  await stale(user('old callback'))
  await mirror.onInboundMessage?.(user('old mirror'))
  expect(sanitize).not.toHaveBeenCalled()
  expect(repl.resolve).not.toHaveBeenCalled()
  expect(repl.record).not.toHaveBeenCalled()
  const message = user('new callback')
  await fresh(message)
  expect(getCommandQueue()).toMatchObject([{ uuid: message.uuid, value: 'clean' }])
  expect(repl.record).toHaveBeenCalledTimes(1)
})

test('a disabled bridge never starts a session even with a verified assistant', async () => {
  const repl = mountBridge(true, false)
  await using view = repl.view
  await setImmediate()
  expect(repl.init).not.toHaveBeenCalled()
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.store.getState().replBridgeConnected).toBe(false)
})

test.each(['verified', 'denied'])('the %s assistant state controls both session lifetime and worker label', async state => {
  const verified = state === 'verified'
  const perpetual = supportsKairos && verified
  const repl = mountBridge(!verified)
  const handle = bridgeHandle()
  {
    await using view = repl.view
    // Entitlement resolution can finish while the bridge dependencies load.
    repl.store.setState(prev => ({ ...prev, kairosEnabled: verified }))
    const options = await repl.options()
    expect(options).toMatchObject({
      initialName: 'fixture', initialMessages: repl.history, kairosEnabled: perpetual, perpetual,
    })
    repl.pending.resolve(handle)
    await setImmediate()
    expect(repl.init).toHaveBeenCalledTimes(1)
    expect(repl.publish).toHaveBeenCalledWith(handle)
    expect(repl.activate).toHaveBeenCalledWith(true)
    expect(repl.store.getState()).toMatchObject({
      replBridgeConnected: true, replBridgeSessionId: 'session_fixture',
      replBridgeEnvironmentId: 'env', replBridgePermissionCallbacks: expect.any(Object),
    })
    expect(repl.upgrade).toHaveBeenCalledTimes(perpetual ? 0 : 1)
    const [append] = repl.setMessages.mock.calls[0]!
    if (typeof append !== 'function') throw new Error('Expected an append-only status update')
    expect(append(repl.history)).toEqual([
      ...repl.history,
      expect.objectContaining({
        subtype: 'bridge_status',
        url: repl.store.getState().replBridgeSessionUrl,
        upgradeNudge: perpetual ? undefined : expect.stringContaining('upgrade'),
      }),
    ])
    options.onInterrupt?.()
    expect(repl.controller.signal.aborted).toBe(true)
  }
  expect(handle.teardown).toHaveBeenCalledTimes(1)
  expect(repl.publish).toHaveBeenLastCalledWith(null)
  expect(repl.activate).toHaveBeenLastCalledWith(false)
  expect(repl.store.getState().replBridgePermissionCallbacks).toBeUndefined()
})

test('cancelling during initialization drops late state updates and closes the returned handle', async () => {
  const repl = mountBridge(true)
  let options: bridge.InitBridgeOptions
  {
    await using view = repl.view
    options = await repl.options()
  }
  const handle = bridgeHandle()
  options.onStateChange?.('failed', '/login')
  repl.pending.resolve(handle)
  await setImmediate()
  expect(handle.teardown).toHaveBeenCalledTimes(1)
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.notify).not.toHaveBeenCalled()
  expect(repl.setMessages).not.toHaveBeenCalled()
  expect(repl.store.getState().replBridgeError).toBeUndefined()
  expect(repl.store.getState().replBridgeConnected).toBe(false)
})

test('a failed precondition preserves the login hint through a null initialization result', async () => {
  const repl = mountBridge(false)
  await using view = repl.view
  const options = await repl.options()
  options.onStateChange?.('failed', '/login')
  repl.pending.resolve(null)
  await setImmediate()
  expect(repl.store.getState().replBridgeError).toBe('/login')
  expect(repl.store.getState().replBridgeConnected).toBe(false)
  expect(repl.notify).toHaveBeenCalledTimes(1)
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.setMessages).not.toHaveBeenCalled()
})
