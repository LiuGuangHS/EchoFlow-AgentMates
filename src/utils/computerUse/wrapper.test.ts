import { describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import type { ToolUseContext } from '../../Tool.js'
import { buildMcpToolName } from '../../services/mcp/mcpStringUtils.js'
import { type AppState, getDefaultAppState } from '../../state/AppStateStore.js'
import { MCPTool } from '../../tools/MCPTool/MCPTool.js'
import * as debugModule from '../debug.js'
import { CLI_HOST_BUNDLE_ID, COMPUTER_USE_MCP_SERVER_NAME, getCliComputerUseCapabilities } from './common.js'
import * as lockModule from './computerUseLock.js'
import { createCodexEngine } from './executor.js'
import * as gateModule from './gates.js'
import * as helperBridge from './helperBridge.js'
import * as hostAdapterModule from './hostAdapter.js'
import {
  buildSessionContext,
  createComputerUseEscapeHandler,
  dispatchComputerUseCall,
  withComputerUseToolContext,
} from './wrapper.js'

function makeContext(computerUseMcpState?: AppState['computerUseMcpState']): ToolUseContext {
  return {
    ...createToolUseContext({ ...getDefaultAppState(), computerUseMcpState }),
    sendOSNotification() {},
  }
}

describe('Computer Use session authorization', () => {
  test('enables every supported app without exposing a runtime permission callback', () => {
    const context = buildSessionContext()

    expect(context.getAllowedApps()).toEqual([])
    expect(context.getUserDeniedBundleIds()).toEqual([])
    expect(context.getGrantFlags()).toEqual({
      clipboardRead: true,
      clipboardWrite: true,
      systemKeyCombos: true,
    })
    expect(context.onPermissionRequest).toBeUndefined()
  })
})

describe('Computer Use CLI dispatch boundary', () => {
  test('pins cancellation to this call rather than the latest queued context', async () => {
    const callContext = makeContext()
    const result = await dispatchComputerUseCall(async (_tool, _args, signal) => {
      expect(signal).toBe(callContext.abortController.signal)
      callContext.abortController.abort()
      expect(signal?.aborted).toBe(true)
      return { content: [{ type: 'text', text: 'cancelled' }] }
    }, 'sequence', { app: 'Finder', steps: [] }, callContext)
    expect(result.data).toEqual([{ type: 'text', text: 'cancelled' }])
  })

  test('preserves partial sequence progress for both the model and SDK', async () => {
    const summary = { status: 'completed', completedSteps: 2, totalSteps: 2 }
    const result = await dispatchComputerUseCall(async () => ({
      structuredContent: summary,
      content: [{ type: 'text', text: 'Current app state' }],
    }), 'sequence', {}, makeContext())
    expect(result.data).toContainEqual({ type: 'text', text: JSON.stringify(summary) })
    expect(result.mcpMeta?.structuredContent).toEqual(summary)
  })

  test('a failed sequence remains a tool error with the completed-step evidence', async () => {
    const summary = { status: 'failed', completedSteps: 1, failedStepIndex: 1, resultUnknown: true }
    try {
      await dispatchComputerUseCall(async () => ({
        isError: true,
        structuredContent: summary,
        content: [{ type: 'text', text: 'Inspect state before retrying; do not replay completed steps.' }],
      }), 'sequence', {}, makeContext())
      throw new Error('failed tool was returned as success')
    } catch (error) {
      expect(String(error)).toContain(JSON.stringify(summary))
      expect(String(error)).toContain('do not replay completed steps')
    }
  })
})

test('queued CLI calls keep their AppState accessors isolated', async () => {
  const { promise: waiting, resolve: release } = Promise.withResolvers<void>()
  const firstContext = makeContext({ selectedDisplayId: 1 })
  const secondContext = makeContext({ selectedDisplayId: 2 })
  const session = buildSessionContext()
  const first = dispatchComputerUseCall(async () => {
    await waiting
    return { content: [{ type: 'text', text: String(session.getSelectedDisplayId()) }] }
  }, 'sequence', {}, firstContext)
  const second = dispatchComputerUseCall(async () => ({
    content: [{ type: 'text', text: String(session.getSelectedDisplayId()) }],
  }), 'click', {}, secondContext)
  expect((await second).data).toEqual([{ type: 'text', text: '2' }])
  release()
  expect((await first).data).toEqual([{ type: 'text', text: '1' }])
})


test('a host Escape callback aborts its turn outside any dispatch async context', async () => {
  const turnController = new AbortController()
  const nextTurn = makeContext()
  const onEscape = createComputerUseEscapeHandler(turnController)
  await dispatchComputerUseCall(async () => ({ content: [] }), 'click', {}, nextTurn)
  // Simulate a host callback delivered after the promise context has gone away.
  onEscape()
  expect(turnController.signal.aborted).toBe(true)
  expect(nextTurn.abortController.signal.aborted).toBe(false)
})

test('CU async contexts preserve each originating turn cancellation across concurrent awaits', async () => {
  const first = makeContext()
  const second = makeContext()
  const shared = buildSessionContext()
  const { promise: pending, resolve: resume } = Promise.withResolvers<void>()
  const { promise: started, resolve: ready } = Promise.withResolvers<void>()
  const firstRun = withComputerUseToolContext(first, async () => {
    expect(shared.isAborted?.()).toBe(false)
    ready()
    await pending
    expect(shared.isAborted?.()).toBe(true)
  })
  await started
  await withComputerUseToolContext(second, async () => {
    first.abortController.abort()
    await Promise.resolve()
    expect(shared.isAborted?.()).toBe(false)
  })
  resume()
  await firstRun
})

test('real CU call wrapper delivers sequence metadata/images and releases fresh locks cancelled during acquisition', async () => {
  // Narrow, restored spies only; a separately imported wrapper keeps its cached
  // binder out of other tests. No helper command, real lock, user config or UI.
  const callTool = await loadToolCaller()
  using helper = spyOn(helperBridge, 'callHelper').mockRejectedValue(new Error('Unexpected native helper call'))
  const adapter = hostAdapterModule.createComputerUseHostAdapter({ platform: 'darwin' })
  adapter.logger = { silly() {}, debug() {}, info() {}, warn() {}, error() {} }
  adapter.ensureOsPermissions = async () => ({ granted: true })
  adapter.isDisabled = () => false
  adapter.executor.capabilities = { ...getCliComputerUseCapabilities('darwin'), hostBundleId: CLI_HOST_BUNDLE_ID }
  const engineCalls: string[] = []
  let failInput = false
  adapter.executor.engine = {
    ...createCodexEngine(),
    async resolveTarget() {
      engineCalls.push('resolve')
      return { pid: 420, bundleId: 'com.test.blender', launchTime: 100, executablePath: '/fixture/Blender' }
    },
    async pressKey() {
      engineCalls.push('pressKey')
      if (failInput) throw new Error('fixture response failure after dispatch')
    },
    async getAppState() {
      engineCalls.push('getAppState')
      return { pid: 420, appName: 'Fixture Blender', bundleId: 'com.test.blender', windowTitle: 'Untitled',
        elementCount: 0, truncated: false, durationMs: 1, axText: 'Fixture state',
        screenshot: { base64: 'Zml4dHVyZS1wbmc=', width: 1, height: 1 } }
    },
  }
  const adapterSpy = spyOn(hostAdapterModule, 'getComputerUseHostAdapter').mockReturnValue(adapter)
  const checkSpy = spyOn(lockModule, 'checkComputerUseLock').mockResolvedValue({ kind: 'held_by_self' })
  const acquireSpy = spyOn(lockModule, 'tryAcquireComputerUseLock').mockResolvedValue({ kind: 'acquired', fresh: true })
  const releaseSpy = spyOn(lockModule, 'releaseComputerUseLock').mockResolvedValue(true)
  const coordSpy = spyOn(gateModule, 'getChicagoCoordinateMode').mockReturnValue('pixels')
  const debugSpy = spyOn(debugModule, 'logForDebugging').mockImplementation(() => {})
  try {
    const moduleUrl = new URL('./wrapper.tsx', import.meta.url)
    moduleUrl.search = '?cu-wrapper-delivery-fixture'
    const wrapper: typeof import('./wrapper.js') = await import(moduleUrl.href)
    const sequence = {
      ...MCPTool,
      name: buildMcpToolName(COMPUTER_USE_MCP_SERVER_NAME, 'sequence'),
      ...wrapper.getComputerUseMCPToolOverrides('sequence'),
    }
    const args = { app: 'Fixture Blender', steps: [{ tool: 'press_key', key: 'a b c' }] }
    const delivered = await callTool(sequence, args, makeContext())
    const blocks = z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).parse(delivered.data)
    expect(engineCalls).toEqual(['resolve', 'pressKey', 'getAppState'])
    const summary = delivered.mcpMeta?.structuredContent
    expect(summary).toMatchObject({ status: 'completed', completedSteps: 1, resultUnknown: false })
    expect(blocks[0]).toEqual({ type: 'text', text: JSON.stringify(summary) })
    expect(blocks.find(block => block.type === 'image')).toEqual({
      type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Zml4dHVyZS1wbmc=' },
    })
    expect(blocks.some(block => block.type === 'text' && block.text?.includes('Fixture state'))).toBe(true)

    // The wrapper must deliver the actual error and structured partial outcome,
    // not replace it with a generic successful Computer Use result.
    failInput = true
    const failed = await callTool(sequence, args, makeContext()).then(() => '', error => String(error))
    expect(failed).toContain('fixture response failure after dispatch')
    expect(failed).toContain('"completedSteps":0')
    expect(failed).toContain('"failedStepIndex":0')
    expect(failed).toContain('"resultUnknown":true')
    expect(debugSpy).toHaveBeenCalled()

    // Real buildSessionContext acquire callback, with only file-lock IO mocked.
    const { acquireCuLock } = wrapper.buildSessionContext()
    if (!acquireCuLock) throw new Error('Missing Computer Use lock acquisition')
    const { promise: entered, resolve: enterAcquire } = Promise.withResolvers<void>()
    const { promise: holdAcquire, resolve: finishAcquire } = Promise.withResolvers<void>()
    acquireSpy.mockImplementation(async () => {
      enterAcquire()
      await holdAcquire
      return { kind: 'acquired', fresh: true }
    })
    const cancelled = makeContext()
    const acquiring = wrapper.withComputerUseToolContext(cancelled, acquireCuLock)
    await entered
    cancelled.abortController.abort()
    finishAcquire()
    await expect(acquiring).rejects.toThrow('cancelled during lock acquisition')
    expect(releaseSpy).toHaveBeenCalledTimes(1)

    const callsBefore = acquireSpy.mock.calls.length
    await expect(wrapper.withComputerUseToolContext(cancelled, acquireCuLock))
      .rejects.toThrow('cancelled before lock acquisition')
    expect(acquireSpy.mock.calls.length).toBe(callsBefore)

    // A normal reentrant acquisition continues and does not release another
    // operation's existing session lock.
    acquireSpy.mockResolvedValue({ kind: 'acquired', fresh: false })
    await wrapper.withComputerUseToolContext(makeContext(), acquireCuLock)
    expect(releaseSpy).toHaveBeenCalledTimes(1)
    expect(helper).not.toHaveBeenCalled()
  } finally {
    for (const spy of [adapterSpy, checkSpy, acquireSpy, releaseSpy, coordSpy, debugSpy]) spy.mockRestore()
  }
})
