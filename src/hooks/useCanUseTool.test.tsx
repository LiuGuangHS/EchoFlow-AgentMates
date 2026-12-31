import { feature } from 'bun:bundle'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test, vi } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { createToolUseContext, permissionTool } from '../../tests/fixtures/toolUseContext.js'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import * as analytics from '../services/analytics/index.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import * as bash from '../tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import * as swarms from '../utils/agentSwarmsEnabled.js'
import * as approvals from '../utils/classifierApprovals.js'
import { AbortError } from '../utils/errors.js'
import * as hooks from '../utils/hooks.js'
import * as log from '../utils/log.js'
import * as messages from '../utils/messages.js'
import * as classifier from '../utils/permissions/bashClassifier.js'
import * as settings from '../utils/settings/settings.js'
import * as permissionLogging from './toolPermission/permissionLogging.js'
import type { CanUseToolFn } from './useCanUseTool.js'

// The root suite enables only TRANSCRIPT_CLASSIFIER. Compile just this hook
// with the Bash feature when needed, leaving the queue and cache as real imports.
const nativeClassifier = feature('BASH_CLASSIFIER') ? true : false
if (!nativeClassifier) {
  const entrypoint = Bun.resolveSync('./useCanUseTool.js', import.meta.dir)
  const build = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    external: ['*'],
    features: ['TRANSCRIPT_CLASSIFIER', 'BASH_CLASSIFIER'],
    sourcemap: 'inline',
  })
  const contents = await build.outputs[0]!.text()
  Bun.plugin({
    name: 'use-can-use-tool-classifier',
    setup(plugin) {
      plugin.module(entrypoint, () => ({ loader: 'js', contents }))
    },
  })
}
const { default: useCanUseTool } = await import('./useCanUseTool.js')

const id = 'toolu_bash_permission'
const input = { command: 'git status --short' }
const updatedInput = { ...input, description: 'Show the working tree' }
const rule = 'Inspect repository status'
const match: classifier.ClassifierResult = {
  matches: true, confidence: 'high', matchedDescription: rule, reason: 'Read only',
}
const noMatch: classifier.ClassifierResult = {
  matches: false, confidence: 'high', reason: 'No rule applies',
}

beforeEach(() => {
  vi.useFakeTimers()
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(swarms, 'isAgentSwarmsEnabled').mockReturnValue(false)
  spyOn(hooks, 'executePermissionRequestHooks').mockImplementation(async function* () {})
  spyOn(messages, 'withMemoryCorrectionHint').mockImplementation(message => message)
  spyOn(approvals, 'setClassifierApproval')
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(permissionLogging, 'logPermissionDecision').mockImplementation(() => {})
  spyOn(log, 'logError').mockImplementation(() => {})
  spyOn(classifier, 'isClassifierPermissionsEnabled').mockReturnValue(true)
  spyOn(classifier, 'getBashPromptAllowDescriptions').mockReturnValue([rule])
})

afterEach(() => {
  bash.consumeSpeculativeClassifierCheck(input.command)
  approvals.clearClassifierChecking(id)
  approvals.deleteClassifierApproval(id)
  mock.restore()
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function requestPermission(options: {
  beforeRequest?: (controller: AbortController) => void
  pending?: boolean
} = {}) {
  const tool = permissionTool({
    name: BASH_TOOL_NAME,
    permissionDecision: {
      behavior: 'ask',
      message: 'Run command?',
      updatedInput,
      pendingClassifierCheck: options.pending === false
        ? undefined
        : { command: input.command, cwd: '/project', descriptions: [rule] },
    },
  })
  const context = createToolUseContext(getDefaultAppState(), {
    tools: [tool], isNonInteractiveSession: false,
  })
  const message = messages.createAssistantMessage({
    content: [{ type: 'tool_use', name: tool.name, id, input, caller: { type: 'direct' } }],
  })
  let queue: ToolUseConfirm[] = []
  let canUseTool!: CanUseToolFn
  function Harness() {
    canUseTool = useCanUseTool((update: React.SetStateAction<ToolUseConfirm[]>) => {
      queue = typeof update === 'function' ? update(queue) : update
    }, mock())
    return null
  }
  renderToScreen(<Harness />, 80)

  const check = Promise.withResolvers<classifier.ClassifierResult>()
  const classify = spyOn(classifier, 'classifyBashCommand')
    .mockReturnValueOnce(check.promise)
    .mockResolvedValue(noMatch)
  const { abortController } = context
  const started = bash.startSpeculativeClassifierCheck(
    input.command,
    context.getAppState().toolPermissionContext,
    abortController.signal,
    context.options.isNonInteractiveSession,
  )
  expect(started).toBe(true)
  options.beforeRequest?.(abortController)

  const decision = canUseTool(tool, input, context, message, id)
  // Let the permission and description promises settle before advancing the clock.
  await setImmediate()
  return { check, classify, decision, abortController, get queue() { return queue } }
}

test('a cleared speculative check cannot approve the next request for the same command', async () => {
  const request = await requestPermission({ beforeRequest: bash.clearSpeculativeChecks })
  expect(request.queue).toHaveLength(1)
  expect(request.classify).toHaveBeenCalledTimes(nativeClassifier ? 2 : 1)
  request.check.resolve(match)
  await setImmediate()
  expect(request.queue[0].input).toEqual(updatedInput)
  expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
  request.queue[0].onReject('Review first')
  expect(await request.decision).toMatchObject({
    behavior: 'ask', message: messages.REJECT_MESSAGE_WITH_REASON_PREFIX + 'Review first',
  })
})

test('an already cancelled request does not wait for the classifier or open a prompt', async () => {
  const request = await requestPermission({ beforeRequest: controller => controller.abort() })
  request.check.resolve(match)
  expect(await request.decision).toMatchObject({ behavior: 'ask', message: messages.REJECT_MESSAGE })
  expect(request.queue).toHaveLength(0)
  expect(permissionLogging.logPermissionDecision).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('an ask without a pending check ignores a matching cached result', async () => {
  const request = await requestPermission({ pending: false })
  request.check.resolve(match)
  await setImmediate()
  expect(bash.peekSpeculativeClassifierCheck(input.command)).toBe(request.check.promise)
  expect(request.queue).toHaveLength(1)
  expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
  request.queue[0].onAllow(updatedInput, [])
  expect(await request.decision).toEqual({ behavior: 'allow', updatedInput, userModified: false })
  expect(vi.getTimerCount()).toBe(0)
})

describe('speculative Bash approvals', () => {
  test('a high confidence match consumes the check and approves the updated input once', async () => {
    const request = await requestPermission()
    request.check.resolve(match)
    expect(await request.decision).toEqual({
      behavior: 'allow', updatedInput, userModified: false,
      decisionReason: {
        type: 'classifier',
        classifier: 'bash_allow',
        reason: `Allowed by prompt rule: "${rule}"`,
      },
    })
    expect(bash.peekSpeculativeClassifierCheck(input.command)).toBeUndefined()
    expect(approvals.setClassifierApproval).toHaveBeenCalledTimes(1)
    expect(approvals.setClassifierApproval).toHaveBeenCalledWith(id, rule)
    expect(approvals.getClassifierApproval(id)).toBe(nativeClassifier ? rule : undefined)
    expect(vi.getTimerCount()).toBe(0)
    expect(request.abortController.signal.aborted).toBe(false)
    vi.advanceTimersByTime(2000)
    await setImmediate()
    expect(request.queue).toHaveLength(0)
    expect(permissionLogging.logPermissionDecision).toHaveBeenCalledTimes(1)
    expect(permissionLogging.logPermissionDecision).toHaveBeenCalledWith(
      expect.objectContaining({ toolUseID: id }),
      { decision: 'accept', source: { type: 'classifier' } },
      undefined,
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  test.each([
    ['no match', noMatch],
    ['medium confidence', { ...match, confidence: 'medium' }],
  ] as const)('defers to the user for %s', async (_, result) => {
    const request = await requestPermission()
    request.check.resolve(result)
    await setImmediate()
    expect(request.classify).toHaveBeenCalledTimes(1)
    expect(request.queue).toHaveLength(1)
    expect(request.queue[0]).toMatchObject({ toolUseID: id, input: updatedInput })
    expect(request.queue[0].classifierCheckInProgress).toBe(nativeClassifier ? false : undefined)
    expect(vi.getTimerCount()).toBe(0)
    request.queue[0].onAllow(updatedInput, [])
    expect(await request.decision).toEqual({ behavior: 'allow', updatedInput, userModified: false })
    expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
  })

  test('waits 2 seconds before prompting and ignores a late match after user interaction', async () => {
    const request = await requestPermission()
    vi.advanceTimersByTime(1999)
    await setImmediate()
    expect(request.queue).toHaveLength(0)
    vi.advanceTimersByTime(1)
    await setImmediate()
    expect(request.queue).toHaveLength(1)
    expect(request.queue[0].permissionResult).toMatchObject({
      behavior: 'ask', pendingClassifierCheck: { command: input.command },
    })
    expect(request.queue[0].classifierCheckInProgress).toBe(nativeClassifier ? true : undefined)
    expect(request.classify).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(200)
    const prompt = request.queue[0]
    if (!prompt?.onUserInteraction) throw new Error('Expected a local permission prompt with an interaction handler')
    prompt.onUserInteraction()
    request.check.resolve(match)
    await setImmediate()
    expect(request.queue[0].classifierCheckInProgress).toBe(nativeClassifier ? false : undefined)
    expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
    request.queue[0].onAbort()
    expect(await request.decision).toMatchObject({ behavior: 'ask', message: messages.REJECT_MESSAGE })
    expect(request.abortController.signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('cancelling a pending check settles before either the classifier or the grace timer fires', async () => {
    const request = await requestPermission()
    expect(vi.getTimerCount()).toBe(1)
    request.abortController.abort()
    const decision = await Promise.race([request.decision, setImmediate({ behavior: 'pending' })])
    expect(decision).toMatchObject({ behavior: 'ask', message: messages.REJECT_MESSAGE })
    expect(vi.getTimerCount()).toBe(0)
    request.check.resolve(match)
    await setImmediate()
    expect(request.queue).toHaveLength(0)
    expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
    expect(permissionLogging.logPermissionDecision).not.toHaveBeenCalled()
  })

  test.each(['match', 'timeout'])('cancellation takes precedence over a later %s', async winner => {
    const request = await requestPermission()
    request.abortController.abort()
    if (winner === 'match') request.check.resolve(match)
    else vi.advanceTimersByTime(2000)
    expect(await request.decision).toMatchObject({ behavior: 'ask', message: messages.REJECT_MESSAGE })
    if (winner === 'timeout') request.check.resolve(match)
    await setImmediate()
    expect(request.queue).toHaveLength(0)
    expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
    expect(analytics.logEvent).toHaveBeenCalledWith('tengu_tool_use_cancelled', expect.anything())
    expect(permissionLogging.logPermissionDecision).not.toHaveBeenCalled()
  })

  test.each([
    ['cancelled', new AbortError('cancelled')],
    ['unavailable', new Error('classifier failed')],
  ] as const)(
    'aborts without prompting when the classifier is %s',
    async (_, error) => {
      const request = await requestPermission()
      const clear = spyOn(approvals, 'clearClassifierChecking')
      request.check.reject(error)
      expect(await request.decision).toMatchObject({ behavior: 'ask', message: messages.REJECT_MESSAGE })
      expect(request.abortController.signal.aborted).toBe(true)
      expect(request.queue).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(clear).toHaveBeenCalledWith(id)
      expect(approvals.setClassifierApproval).not.toHaveBeenCalled()
      if (error instanceof AbortError) {
        expect(log.logError).not.toHaveBeenCalled()
        expect(analytics.logEvent).toHaveBeenCalledWith('tengu_tool_use_cancelled', expect.anything())
      } else {
        expect(log.logError).toHaveBeenCalledWith(error)
      }
    },
  )
})
