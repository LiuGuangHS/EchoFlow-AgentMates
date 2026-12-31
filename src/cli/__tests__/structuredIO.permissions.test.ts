import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { SDKControlRequestSchema } from '../../entrypoints/sdk/controlSchemas.js'
import {
  createSyntheticAssistantMessage,
  createToolStub,
} from '../../remote/remotePermissionBridge.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import * as hooks from '../../utils/hooks.js'
import { createReadRuleSuggestion } from '../../utils/permissions/PermissionUpdate.js'
import type { PermissionUpdate } from '../../utils/permissions/PermissionUpdateSchema.js'
import { toolAlwaysAllowedRule } from '../../utils/permissions/permissions.js'
import { getSessionState, notifySessionStateChanged } from '../../utils/sessionState.js'
import * as settings from '../../utils/settings/settings.js'
import { Stream } from '../../utils/stream.js'
import { StructuredIO } from '../structuredIO.js'

const input = { file_path: '/project/docs/report.md' }
const prompt = { toolName: 'Read', input, toolUseId: 'tool' }
const once = {
  behavior: 'allow',
  updatedInput: {},
  decisionClassification: 'user_temporary',
} as const
const read = createReadRuleSuggestion('/project/docs')!
const setMode = { type: 'setMode', destination: 'session' } as const

async function finish(io: StructuredIO, channel: Stream<string>, requestId?: string, response: object = once) {
  if (requestId) {
    channel.enqueue(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    }))
  }
  channel.done()
  await io.structuredInput.next()
}

test('invalid mailbox suggestions reject before queuing a prompt or notifying the bridge', async () => {
  const io = new StructuredIO(new Stream<string>())
  const sent = mock(() => {})
  io.setOnControlRequestSent(sent)
  const invalid: unknown[] = [
    setMode,
    { ...read, rules: [{ toolName: 'Read', path: '/project/docs' }] },
    { ...read, scope: '/project/docs' },
  ]
  if (!feature('TRANSCRIPT_CLASSIFIER')) invalid.push({ ...setMode, mode: 'auto' })
  for (const item of invalid) {
    const result = io.askHostForToolPermission({
      ...prompt,
      permissionSuggestions: [read, item],
    })
    expect(io.getPendingPermissionRequests()).toHaveLength(0)
    await expect(result).rejects.toThrow('Invalid permission_suggestions')
  }
  expect(sent).not.toHaveBeenCalled()
  io.outbound.done()
  expect((await io.outbound.next()).done).toBe(true)
})

test('mailbox asks preserve scope and order through the SDK without granting the suggestions', async () => {
  const channel = new Stream<string>()
  const io = new StructuredIO(channel)
  const suggestions = [
    read,
    { ...setMode, mode: feature('TRANSCRIPT_CLASSIFIER') ? 'auto' : 'plan' },
  ] satisfies PermissionUpdate[]
  const result = io.askHostForToolPermission({
    ...prompt,
    permissionSuggestions: suggestions,
    displayName: 'worker',
  })
  const outbound = (await io.outbound.next()).value
  await finish(io, channel, io.getPendingPermissionRequests()[0]?.request_id)
  expect(SDKControlRequestSchema().parse(outbound).request).toEqual({
    subtype: 'can_use_tool',
    tool_name: 'Read',
    tool_use_id: 'tool',
    input,
    display_name: 'worker',
    permission_suggestions: suggestions,
  })
  expect(await result).toEqual(once)
  expect(io.getPendingPermissionRequests()).toHaveLength(0)
})

test('a tool available only on the remote host can describe a request but cannot execute locally', async () => {
  const tool = createToolStub('RemoteTool')
  const context = createToolUseContext(getDefaultAppState())
  const args = { name: 'review', details: { steps: 2 } }
  expect(tool.isEnabled()).toBe(false)
  expect(tool.inputSchema.parse(args)).toEqual(args)
  expect(tool.inputSchema.safeParse(null).success).toBe(false)
  expect(await tool.checkPermissions(args, context)).toMatchObject({ behavior: 'deny' })
  const callTool = await loadToolCaller()
  await expect(callTool(tool, args, context)).rejects.toThrow('only available in the remote session')
})

async function liveAsk(suggestions: PermissionUpdate[], response: object = once) {
  const previous = getSessionState()
  const channel = new Stream<string>()
  const io = new StructuredIO(channel)
  const setAppState = mock(() => {})
  const context = { ...createToolUseContext(getDefaultAppState()), setAppState }
  const request = { subtype: 'can_use_tool' as const, tool_name: 'Read', tool_use_id: 'tool', input }
  try {
    const promptShown = mock(() => {})
    const decision = io.createCanUseTool(promptShown)(
      createToolStub('Read'),
      input,
      context,
      createSyntheticAssistantMessage(request, 'id'),
      'tool',
      { behavior: 'ask', message: 'Read?', suggestions, blockedPath: input.file_path },
    )
    const [pending] = io.getPendingPermissionRequests()
    await finish(io, channel, pending?.request_id, response)
    return { decision: await decision, pending, setAppState, promptShown }
  } finally {
    notifySessionStateChanged(previous)
  }
}

const image = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
}

test.each(['allow', 'deny'] as const)('a live %s delivers image feedback outside the diagnostic reason', async behavior => {
  const contentBlocks = [image, { type: 'text', text: '[Image source: sample.png]' }]
  const response = behavior === 'allow' ? once : { behavior, message: 'see image' }
  const { decision, setAppState } = await liveAsk([], { ...response, contentBlocks })
  expect(decision).toMatchObject({
    behavior,
    contentBlocks,
    decisionReason: { type: 'permissionPromptTool', toolResult: response },
  })
  expect(decision.decisionReason).not.toHaveProperty('toolResult.contentBlocks')
  expect(setAppState).not.toHaveBeenCalled()
})

test.each([
  { type: 'tool_use', id: 'forged', name: 'Read', input },
  { ...image, source: { type: 'url', url: 'https://example.invalid/image' } },
  { ...image, source: { ...image.source, media_type: 'image/svg+xml' } },
  { ...image, source: { ...image.source, data: 'invalid!' } },
])('unsupported feedback cannot authorize a live call (%p)', async block => {
  const { decision } = await liveAsk([], { ...once, contentBlocks: [image, block] })
  expect(decision.behavior).toBe('deny')
})

test.each(['hook', 'sdk'])('only the winning %s decision can commit SDK permission updates', async winner => {
  const previous = getSessionState()
  const channel = new Stream<string>()
  const io = new StructuredIO(channel)
  const release = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<void>()
  const updates: PermissionUpdate[] = [
    { type: 'addDirectories', destination: 'userSettings', directories: ['/failed'] },
    { type: 'addDirectories', destination: 'session', directories: ['/session'] },
  ]
  using write = spyOn(settings, 'updateSettingsForSource')
    .mockReturnValue({ error: new Error('fixture contention') })
  using hook = spyOn(hooks, 'executePermissionRequestHooks').mockImplementation(async function* () {
    await release.promise
    try {
      yield { permissionRequestResult: {
        behavior: 'allow' as const, updatedInput: { path: 'hook' }, updatedPermissions: updates,
      } }
    } finally {
      completed.resolve()
    }
  })
  const context = createToolUseContext(getDefaultAppState())
  const request = { subtype: 'can_use_tool' as const, tool_name: 'Read', tool_use_id: 'tool', input }
  try {
    const pending = io.createCanUseTool()(
      createToolStub('Read'), input, context, createSyntheticAssistantMessage(request, 'id'),
      'tool', { behavior: 'ask', message: 'Read?' },
    )
    const [sent] = io.getPendingPermissionRequests()
    if (!sent) throw new Error('Missing SDK prompt')
    expect((await io.outbound.next()).value).toEqual(sent)
    if (winner === 'sdk') await finish(io, channel, sent.request_id)
    else release.resolve()
    const decision = await pending
    release.resolve()
    await completed.promise
    expect(hook).toHaveBeenCalledTimes(1)
    expect(decision).toMatchObject({
      behavior: 'allow', updatedInput: winner === 'sdk' ? input : { path: 'hook' },
      decisionReason: { type: winner === 'sdk' ? 'permissionPromptTool' : 'hook' },
    })
    if (winner === 'hook') {
      expect((await io.outbound.next()).value).toEqual({
        type: 'control_cancel_request', request_id: sent.request_id,
      })
      await finish(io, channel)
    }
    io.outbound.done()
    expect((await io.outbound.next()).done).toBe(true)
    expect(io.getPendingPermissionRequests()).toHaveLength(0)
    expect(write).toHaveBeenCalledTimes(winner === 'sdk' ? 0 : 1)
    const dirs = context.getAppState().toolPermissionContext.additionalWorkingDirectories
    expect([...dirs.keys()]).toEqual(winner === 'sdk' ? [] : ['/session'])
  } finally {
    release.resolve()
    notifySessionStateChanged(previous)
  }
})

test('a replayed SDK approval revokes a legacy grant once even when the settings write fails', async () => {
  const previous = getSessionState()
  const channel = new Stream<string>()
  const io = new StructuredIO(channel)
  const resolved = mock((_requestId: string) => {})
  const orphan = mock(async () => {})
  io.setOnControlRequestResolved(resolved)
  io.setUnexpectedResponseCallback(orphan)
  using write = spyOn(settings, 'updateSettingsForSource')
    .mockReturnValue({ error: new Error('fixture contention') })
  const state = getDefaultAppState()
  const context = createToolUseContext({
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysAllowRules: { userSettings: ['KillShell', 'Read'] },
    },
  })
  const stop = { name: 'TaskStop' }
  const request = { subtype: 'can_use_tool' as const, tool_name: 'Read', tool_use_id: 'tool', input }
  try {
    expect(toolAlwaysAllowedRule(context.getAppState().toolPermissionContext, stop)?.source).toBe('userSettings')
    const pending = io.createCanUseTool()(
      createToolStub('Read'), input, context, createSyntheticAssistantMessage(request, 'id'),
      'tool', { behavior: 'ask', message: 'Read?' },
    )
    const [sent] = io.getPendingPermissionRequests()
    if (!sent) throw new Error('Missing SDK prompt')
    expect((await io.outbound.next()).value).toEqual(sent)
    const session = { type: 'addDirectories', destination: 'session', directories: ['/session'] }
    const response = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success', request_id: sent.request_id,
        response: {
          behavior: 'allow', updatedInput: {}, toolUseID: 'tool', decisionClassification: 'user_permanent',
          updatedPermissions: [
            { type: 'removeRules', behavior: 'allow', destination: 'userSettings', rules: [{ toolName: stop.name }] },
            { type: 'addRules', behavior: 'allow', destination: 'userSettings', rules: [{ toolName: 'Write' }] },
            session,
          ],
        },
      },
    })
    channel.enqueue(response + '\n' + response)
    await finish(io, channel)
    expect(await pending).toMatchObject({
      behavior: 'allow', updatedInput: input, toolUseID: 'tool', updatedPermissions: [session],
      decisionReason: { type: 'permissionPromptTool', toolResult: { decisionClassification: 'user_temporary' } },
    })
    expect(write).toHaveBeenCalledTimes(1)
    expect(resolved).toHaveBeenCalledTimes(1)
    expect(resolved).toHaveBeenCalledWith(sent.request_id)
    expect(orphan).not.toHaveBeenCalled()
    expect(io.getPendingPermissionRequests()).toHaveLength(0)
    io.outbound.done()
    expect((await io.outbound.next()).done).toBe(true)
    const current = context.getAppState().toolPermissionContext
    expect(toolAlwaysAllowedRule(current, stop)).toBeNull()
    expect(current.alwaysAllowRules.userSettings).toEqual(['Read'])
    expect([...current.additionalWorkingDirectories.keys()]).toEqual(['/session'])
  } finally {
    notifySessionStateChanged(previous)
  }
})

test('a live ask keeps the blocked path and allow-once leaves permission state alone', async () => {
  const { decision, pending, setAppState } = await liveAsk([read])
  expect(pending.request).toMatchObject({
    permission_suggestions: [read],
    blocked_path: input.file_path,
  })
  expect(decision).toMatchObject({ behavior: 'allow', updatedInput: input })
  expect(setAppState).not.toHaveBeenCalled()
})

test('a malformed live suggestion fails before any permission prompt', async () => {
  const { decision, pending, promptShown } = await liveAsk([
    read,
    { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Read' }] },
  ])
  expect(decision).toMatchObject({
    behavior: 'deny',
    message: expect.stringContaining('Invalid permission_suggestions'),
  })
  expect(pending).toBeUndefined()
  expect(promptShown).not.toHaveBeenCalled()
})
