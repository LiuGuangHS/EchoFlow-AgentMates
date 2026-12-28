// SDK Core Types - Common serializable types used by both SDK consumers and SDK builders.
//
// coreTypes.generated.ts infers the public types from the internal Zod
// schemas in coreSchemas.ts and supplies their external SDK payload types.

import type { z } from 'zod/v4'
import type { ModelUsageSchema } from './coreSchemas.js'

// Re-export sandbox types for SDK consumers
export type {
  SandboxFilesystemConfig,
  SandboxIgnoreViolations,
  SandboxNetworkConfig,
  SandboxSettings,
} from '../sandboxTypes.js'
export * from './coreTypes.generated.js'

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
export type ModelUsage = z.infer<ReturnType<typeof ModelUsageSchema>>
