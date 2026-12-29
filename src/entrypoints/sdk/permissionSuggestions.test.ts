import { feature } from 'bun:bundle'
import { expect, expectTypeOf, test } from 'bun:test'
import type { BridgePermissionCallbacks } from '../../bridge/bridgePermissionCallbacks.js'
import type { RemoteSessionCallbacks } from '../../remote/RemoteSessionManager.js'
import type { DirectConnectCallbacks } from '../../server/directConnectManager.js'
import { hookJSONOutputSchema, isSyncHookJSONOutput } from '../../types/hooks.js'
import type { PermissionAskDecision } from '../../types/permissions.js'
import type { executePermissionRequestHooks } from '../../utils/hooks.js'
import {
  type PermissionUpdate,
  permissionUpdateSchema,
} from '../../utils/permissions/PermissionUpdateSchema.js'
import {
  SDKControlPermissionRequestSchema,
  SDKControlRequestSchema,
  SDKControlSetPermissionModeRequestSchema,
  StdinMessageSchema,
  StdoutMessageSchema,
} from './controlSchemas.js'
import type { SDKControlPermissionRequest } from './controlTypes.js'
import {
  HookInputSchema,
  SDKMessageSchema,
  PermissionRequestHookInputSchema,
  PermissionRequestHookSpecificOutputSchema,
  PermissionResultSchema,
} from './coreSchemas.js'

const read = {
  type: 'addRules',
  destination: 'session',
  behavior: 'allow',
  rules: [{ toolName: 'Read', ruleContent: '//project/docs/**' }],
} satisfies PermissionUpdate
const mode = { type: 'setMode', destination: 'session' } as const
const auto = { ...mode, mode: 'auto' }
const classifierEnabled = feature('TRANSCRIPT_CLASSIFIER') ? true : false
const control = { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'id', input: {} } as const
const hook = {
  session_id: 'session',
  transcript_path: 'transcript.jsonl',
  cwd: '/project',
  hook_event_name: 'PermissionRequest' as const,
  tool_name: 'Read',
  tool_input: {},
}

function accepts(suggestions: unknown) {
  const field = { permission_suggestions: suggestions }
  const frame = {
    type: 'control_request',
    request_id: 'request',
    request: { ...control, ...field },
  }
  return [
    SDKControlRequestSchema().safeParse(frame).success,
    HookInputSchema().safeParse({ ...hook, ...field }).success,
  ]
}

test('bridge, DirectConnect and RemoteSession agree on required suggestion fields', () => {
  type Wire = SDKControlPermissionRequest['permission_suggestions']
  type Ask = PermissionAskDecision['suggestions']
  type Bridge = Parameters<BridgePermissionCallbacks['sendRequest']>[5]
  type Direct = Parameters<DirectConnectCallbacks['onPermissionRequest']>[0]
  type Remote = Parameters<RemoteSessionCallbacks['onPermissionRequest']>[0]
  type HookSuggestions = Parameters<typeof executePermissionRequestHooks>[5]
  expectTypeOf<Bridge>().toExtend<Wire>()
  expectTypeOf<Direct['permission_suggestions']>().toExtend<Ask>()
  expectTypeOf<Remote['permission_suggestions']>().toExtend<Ask>()
  expectTypeOf<Ask>().toExtend<HookSuggestions>()
  expectTypeOf<typeof mode>().not.toExtend<NonNullable<Wire>[number]>()
  const field = {
    permission_suggestions: [
      read,
      { ...read, type: 'replaceRules', behavior: 'ask' },
      { ...read, type: 'removeRules', behavior: 'deny' },
      { ...mode, mode: 'acceptEdits' },
      { type: 'addDirectories', destination: 'session', directories: ['/project/a b'] },
      { type: 'removeDirectories', destination: 'session', directories: ['/old'] },
      { ...read, rules: [{ toolName: 'WebSearch' }] },
    ] satisfies PermissionUpdate[],
  }
  const request = { ...control, ...field, blocked_path: '/project/docs/report.md' }
  expect(SDKControlPermissionRequestSchema().parse(request)).toEqual(request)
  const hookInput = { ...hook, ...field }
  expect(PermissionRequestHookInputSchema().parse(hookInput)).toEqual(hookInput)
})

test('control and hook reject the entire batch if any constraint would be lost', () => {
  for (const invalid of [
    { ...read, scope: 'docs' },
    { ...read, rules: [{ ...read.rules[0], path: '/project/docs' }] },
    { ...read, rules: [{ toolName: 'WebSearch', rule_content: 'docs' }] },
    { ...read, rules: [{ toolName: 'Read' }] },
    { ...read, rules: [{ toolName: 'Read', ruleContent: '*' }] },
    { ...read, rules: [{ toolName: 'Edit', ruleContent: ' ' }] },
    { type: 'addDirectories', destination: 'session', directories: [] },
    { type: 'removeDirectories', destination: 'session', directories: [''] },
    { type: 'addDirectories', destination: 'session' },
    { type: 'setMode', mode: 'plan' },
    mode,
    { ...mode, mode: 'bubble' },
    { ...mode, mode: 'plan', path: '/project' },
  ]) {
    expect(accepts([read, invalid]), JSON.stringify(invalid)).toEqual([false, false])
  }
  expect(accepts(null)).toEqual([false, false])
  expect(accepts([])).toEqual([true, true])
  expect(accepts(undefined)).toEqual([true, true])
})

test('only classifier-enabled builds accept auto suggestions', () => {
  expect(accepts([read, auto])).toEqual([classifierEnabled, classifierEnabled])
})

test('classifier mode travels only on the internal CLI transport when enabled', () => {
  const command = {
    type: 'control_request', request_id: 'mode', request: { subtype: 'set_permission_mode', mode: 'auto' },
  }
  const status = {
    type: 'system', subtype: 'status', status: null, permissionMode: 'auto', uuid: 'event', session_id: 'session',
  }
  expect(SDKControlRequestSchema().safeParse(command).success).toBe(false)
  expect(SDKMessageSchema().safeParse(status).success).toBe(false)
  expect(StdinMessageSchema().safeParse(command).success).toBe(classifierEnabled)
  expect(StdoutMessageSchema().safeParse(status).success).toBe(classifierEnabled)
  expect(StdoutMessageSchema().safeParse({ ...status, permissionMode: 'bubble' }).success).toBe(false)
})

test('suggestion validation preserves each existing permission decision and command contract', () => {
  const decision = { behavior: 'allow', updatedPermissions: [auto] }
  const local = hookJSONOutputSchema().safeParse({
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision },
  })
  expect(local.success).toBe(classifierEnabled)
  if (local.success) {
    expect(isSyncHookJSONOutput(local.data)).toBe(true)
    expect(local.data).toMatchObject({ hookSpecificOutput: { decision } })
  }
  expect(PermissionResultSchema().safeParse(decision).success).toBe(false)
  expect(PermissionRequestHookSpecificOutputSchema().safeParse({
    hookEventName: 'PermissionRequest', decision,
  }).success).toBe(false)
  expect(SDKControlSetPermissionModeRequestSchema().safeParse({
    subtype: 'set_permission_mode', mode: 'auto',
  }).success).toBe(false)
  expect(permissionUpdateSchema().safeParse(auto).success).toBe(classifierEnabled)
  const toolWide = { ...read, rules: [{ toolName: 'Read' }] }
  const grant = { behavior: 'allow' as const, updatedPermissions: [toolWide] }
  expect(PermissionResultSchema().parse(grant)).toEqual(grant)
  expect(permissionUpdateSchema().parse(toolWide)).toEqual(toolWide)
})
