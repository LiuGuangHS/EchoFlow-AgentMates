// SDK Core Types - Common serializable types used by both SDK consumers and SDK builders.
// Wire fields are inferred from the internal schemas. Type-only imports
// keep the public constants independent of the validators at runtime.

import type { BetaMessage, BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'node:crypto'
import type { z } from 'zod/v4'
import type * as schemas from './coreSchemas.js'
import type { NonNullableUsage } from './sdkUtilityTypes.js'

// Re-export sandbox types for SDK consumers
export type {
  SandboxFilesystemConfig,
  SandboxIgnoreViolations,
  SandboxNetworkConfig,
  SandboxSettings,
} from '../sandboxTypes.js'

// Re-export utility types that can't be expressed as Zod schemas
export type { NonNullableUsage } from './sdkUtilityTypes.js'
export type { SessionInfo as SDKSessionInfo } from '../../utils/listSessionsImpl.js'

// Shared by the control schema and CLI handler without loading the agent.
export const PROMPT_OPTIMIZE_MAX_CHARS = 64_000

// Const arrays for runtime usage
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
  'PermissionDenied',
  'Setup',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'Elicitation',
  'ElicitationResult',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
] as const

export const EXIT_REASONS = [
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'other',
  'bypass_permissions_disabled',
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]
export type ExitReason = (typeof EXIT_REASONS)[number]

type FromSchema<T extends () => z.ZodType> = z.infer<ReturnType<T>>

// With strictNullChecks off, Zod can infer nullable fields as optional.
// Require each key only on the union members that declare it.
type RequiredFields<T, Keys extends PropertyKey> = T extends unknown
  ? T & Required<Pick<T, Keys & keyof T>>
  : never

export type ModelUsage = FromSchema<typeof schemas.ModelUsageSchema>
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
export type SDKAssistantMessageError = FromSchema<typeof schemas.SDKAssistantMessageErrorSchema>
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

export type SDKUserMessageReplay = Extract<WireMessage, { type: 'user', isReplay: true }> & {
  message: MessageParam
}
export type SDKAssistantMessage = Extract<WireMessage, { type: 'assistant' }> & {
  // Local providers and older transcripts can omit response-only SDK metadata.
  message: Pick<BetaMessage, 'id' | 'model' | 'role' | 'content' | 'stop_reason' | 'usage'> &
    Partial<BetaMessage>
}
export type SDKAPIRetryMessage = Extract<WireMessage, { subtype: 'api_retry' }>
export type SDKSystemMessage = Extract<WireMessage, { type: 'system', subtype: 'init' }>
export type SDKCompactBoundaryMessage = Extract<WireMessage, { subtype: 'compact_boundary' }>
export type SDKToolProgressMessage = Extract<WireMessage, { type: 'tool_progress' }>
export type SDKPartialAssistantMessage = Extract<WireMessage, { type: 'stream_event' }> & {
  event: BetaRawMessageStreamEvent
}
export type SDKResultMessage = Extract<WireMessage, { type: 'result' }> & {
  usage: NonNullableUsage
}
export type SDKResultSuccess = Extract<SDKResultMessage, { subtype: 'success' }>
