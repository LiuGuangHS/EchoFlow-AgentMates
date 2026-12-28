import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { UUID } from 'node:crypto'
import type { z } from 'zod/v4'
import type * as schemas from './coreSchemas.js'
import type { NonNullableUsage } from './sdkUtilityTypes.js'

type FromSchema<T extends () => z.ZodType> = z.infer<ReturnType<T>>

// With strictNullChecks off, Zod can infer nullable fields as optional.
// Require each key only on the union members that declare it.
type RequiredFields<T, Keys extends PropertyKey> = T extends unknown
  ? T & Required<Pick<T, Keys & keyof T>>
  : never

export type ApiKeySource = FromSchema<typeof schemas.ApiKeySourceSchema>
export type ModelInfo = FromSchema<typeof schemas.ModelInfoSchema>
export type McpServerStatus = FromSchema<typeof schemas.McpServerStatusSchema>
export type PermissionResult = FromSchema<typeof schemas.PermissionResultSchema>
export type RewindFilesResult = FromSchema<typeof schemas.RewindFilesResultSchema>

export type HookInput = RequiredFields<
  FromSchema<typeof schemas.HookInputSchema>,
  'custom_instructions'
>
type InputFor<Event extends HookInput['hook_event_name']> = Extract<
  HookInput,
  { hook_event_name: Event }
>

export type PreToolUseHookInput = InputFor<'PreToolUse'>
export type PostToolUseHookInput = InputFor<'PostToolUse'>
export type PostToolUseFailureHookInput = InputFor<'PostToolUseFailure'>
export type PermissionDeniedHookInput = InputFor<'PermissionDenied'>
export type NotificationHookInput = InputFor<'Notification'>
export type UserPromptSubmitHookInput = InputFor<'UserPromptSubmit'>
export type SessionStartHookInput = InputFor<'SessionStart'>
export type SessionEndHookInput = InputFor<'SessionEnd'>
export type StopHookInput = InputFor<'Stop'>
export type StopFailureHookInput = InputFor<'StopFailure'>
export type SubagentStartHookInput = InputFor<'SubagentStart'>
export type SubagentStopHookInput = InputFor<'SubagentStop'>
export type PreCompactHookInput = InputFor<'PreCompact'>
export type PostCompactHookInput = InputFor<'PostCompact'>
export type PermissionRequestHookInput = InputFor<'PermissionRequest'>
export type SetupHookInput = InputFor<'Setup'>
export type TeammateIdleHookInput = InputFor<'TeammateIdle'>
export type TaskCreatedHookInput = InputFor<'TaskCreated'>
export type TaskCompletedHookInput = InputFor<'TaskCompleted'>
export type ElicitationHookInput = InputFor<'Elicitation'>
export type ElicitationResultHookInput = InputFor<'ElicitationResult'>
export type ConfigChangeHookInput = InputFor<'ConfigChange'>
export type InstructionsLoadedHookInput = InputFor<'InstructionsLoaded'>
export type CwdChangedHookInput = InputFor<'CwdChanged'>
export type FileChangedHookInput = InputFor<'FileChanged'>

export type SDKStatus = FromSchema<typeof schemas.SDKStatusSchema>
export type SDKRateLimitInfo = FromSchema<typeof schemas.SDKRateLimitInfoSchema>
export type SDKPermissionDenial = FromSchema<typeof schemas.SDKPermissionDenialSchema>

// Restore UUID placeholders, including the preserved segment of a compaction.
type WithUUIDs<T> = {
  [K in keyof T]: K extends 'uuid' | 'head_uuid' | 'anchor_uuid' | 'tail_uuid'
    ? UUID
    : K extends 'compact_metadata' | 'preserved_segment'
      ? WithUUIDs<T[K]>
      : T[K]
}

type WireMessage = WithUUIDs<
  RequiredFields<FromSchema<typeof schemas.SDKMessageSchema>, 'parent_tool_use_id' | 'stop_reason'>
>

export type SDKCompactBoundaryMessage = Extract<WireMessage, { subtype: 'compact_boundary' }>
export type SDKToolProgressMessage = Extract<WireMessage, { type: 'tool_progress' }>
export type SDKPartialAssistantMessage = Extract<WireMessage, { type: 'stream_event' }> & {
  event: BetaRawMessageStreamEvent
}
export type SDKResultMessage = Extract<WireMessage, { type: 'result' }> & {
  usage: NonNullableUsage
}
export type SDKResultSuccess = Extract<SDKResultMessage, { subtype: 'success' }>
