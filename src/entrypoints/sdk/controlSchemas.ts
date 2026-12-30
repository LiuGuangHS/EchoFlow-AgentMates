/**
 * SDK Control Schemas - Zod schemas for the control protocol.
 *
 * These schemas define the control protocol between SDK implementations and the CLI.
 * Used by SDK builders (e.g., Python SDK) to communicate with the CLI process.
 *
 * SDK consumers should use coreSchemas.ts instead.
 */

import { ElicitResultSchema, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import { MODEL_REASONING_EFFORTS } from '../../shared/modelReasoning.js'
import { PROMPT_OPTIMIZE_MAX_CHARS } from './coreTypes.js'
import { scheduledTaskMessageInputSchema } from '../../utils/scheduledTaskMessage.js'
import { sessionMessageInputSchema } from '../../utils/sessionMessageInbox.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { externalPermissionModeSchema } from '../../utils/permissions/PermissionMode.js'
import {
  AccountInfoSchema,
  AgentDefinitionSchema,
  AgentInfoSchema,
  FastModeStateSchema,
  HookEventSchema,
  HookInputSchema,
  McpServerConfigForProcessTransportSchema,
  McpServerStatusSchema,
  ModelInfoSchema,
  PermissionModeSchema,
  PermissionSuggestionsSchema,
  SDKMessageSchema,
  SDKPostTurnSummaryMessageSchema,
  SDKStatusMessageSchema,
  SDKStreamlinedTextMessageSchema,
  SDKStreamlinedToolUseSummaryMessageSchema,
  SDKSystemMessageSchema,
  SDKUserMessageSchema,
  SlashCommandSchema,
  UUIDPlaceholder,
} from './coreSchemas.js'

// ============================================================================
// External Type Placeholders
// ============================================================================

export const JSONRPCMessagePlaceholder = lazySchema(() => JSONRPCMessageSchema)

// ============================================================================
// Hook Callback Types
// ============================================================================

export const SDKHookCallbackMatcherSchema = lazySchema(() =>
  z
    .object({
      matcher: z.string().optional(),
      hookCallbackIds: z.array(z.string()),
      timeout: z.number().optional(),
    })
    .describe('Configuration for matching and routing hook callbacks.'),
)

// ============================================================================
// Control Request Types
// ============================================================================

export const SDKControlInitializeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('initialize'),
      hooks: z
        .partialRecord(HookEventSchema(), z.array(SDKHookCallbackMatcherSchema()))
        .nullish(),
      sdkMcpServers: z.array(z.string()).optional(),
      jsonSchema: z.record(z.string(), z.unknown()).optional(),
      systemPrompt: z.string().optional(),
      appendSystemPrompt: z.string().optional(),
      agents: z.record(z.string(), AgentDefinitionSchema()).optional(),
      promptSuggestions: z.boolean().optional(),
      agentProgressSummaries: z.boolean().optional(),
    })
    .describe(
      'Initializes the SDK session with hooks, MCP servers, and agent configuration.',
    ),
)

export const SDKControlInitializeResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      output_style: z.string(),
      available_output_styles: z.array(z.string()),
      models: z.array(ModelInfoSchema()),
      account: AccountInfoSchema(),
      pid: z
        .number()
        .optional()
        .describe('@internal CLI process PID for tmux socket isolation'),
      fast_mode_state: FastModeStateSchema().optional(),
    })
    .describe(
      'Response from session initialization with available commands, models, and account info.',
    ),
)

export const SDKControlInterruptRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('interrupt'),
    })
    .describe('Interrupts the currently running conversation turn.'),
)


export const SDKControlPermissionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('can_use_tool'),
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()),
      permission_suggestions: PermissionSuggestionsSchema(),
      blocked_path: z.string().optional(),
      decision_reason: z.string().optional(),
      title: z.string().optional(),
      display_name: z.string().optional(),
      tool_use_id: z.string(),
      agent_id: z.string().optional(),
      description: z.string().optional(),
    })
    .describe('Requests permission to use a tool with the given input.'),
)

/**
 * Hands the CLI process the token that authenticates Computer Use approval
 * callbacks from the desktop shell.
 *
 * The length is pinned rather than left open: the token is a 256-bit value
 * rendered as lowercase hex, and accepting anything shorter would let a
 * truncated or placeholder value install itself as a working credential.
 */
export const SDKControlSetComputerUseApprovalTokenRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_computer_use_approval_token'),
      token: z
        .string()
        .regex(/^[a-f0-9]{64}$/, 'must be 64 lowercase hex characters'),
    })
    .describe(
      'Installs the desktop-issued token that authenticates Computer Use approval requests.',
    ),
)

export const SDKControlSetPermissionModeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_permission_mode'),
      mode: PermissionModeSchema(),
      ultraplan: z
        .boolean()
        .optional()
        .describe('@internal CCR ultraplan session marker.'),
    })
    .describe('Sets the permission mode for tool execution handling.'),
)

export const SDKControlSetModelRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_model'),
      model: z.string().nullish(),
    })
    .describe('Sets the model to use for subsequent conversation turns.'),
)

export const SDKControlSetMaxThinkingTokensRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_max_thinking_tokens'),
      max_thinking_tokens: z.number().nullable(),
    })
    .describe(
      'Sets the maximum number of thinking tokens for extended thinking.',
    ),
)

export const SDKControlSetPromptSuggestionsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_prompt_suggestions'),
      enabled: z.boolean(),
    })
    .describe(
      'Turns next-prompt suggestions on or off for subsequent turns. Unlike the initialize option, it can be sent at any time.',
    ),
)

export const SDKControlMcpStatusRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_status'),
    })
    .describe('Requests the current status of all MCP server connections.'),
)

export const SDKControlMcpStatusResponseSchema = lazySchema(() =>
  z
    .object({
      mcpServers: z.array(McpServerStatusSchema()),
    })
    .describe(
      'Response containing the current status of all MCP server connections.',
    ),
)

export const SDKControlGetContextUsageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_context_usage'),
      estimateOnly: z.boolean().optional(),
    })
    .describe(
      'Requests a breakdown of current context window usage by category.',
    ),
)

export const SDKControlGetSessionUsageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_session_usage'),
    })
    .describe('Requests accumulated cost and token usage for the current session.'),
)

const usageCostKind = lazySchema(() => z.enum(['reported', 'estimate', 'mixed']))

export const SDKControlGetSessionUsageResponseSchema = lazySchema(() =>
  z
    .object({
      totalCostUSD: z.number(),
      costDisplay: z.string(),
      costKind: usageCostKind().optional(),
      hasUnknownModelCost: z.boolean(),
      totalAPIDuration: z.number(),
      totalDuration: z.number(),
      totalLinesAdded: z.number(),
      totalLinesRemoved: z.number(),
      totalInputTokens: z.number(),
      totalOutputTokens: z.number(),
      totalCacheReadInputTokens: z.number(),
      totalCacheCreationInputTokens: z.number(),
      totalWebSearchRequests: z.number(),
      models: z.array(
        z.object({
          model: z.string(),
          displayName: z.string(),
          inputTokens: z.number(),
          outputTokens: z.number(),
          cacheReadInputTokens: z.number(),
          cacheCreationInputTokens: z.number(),
          webSearchRequests: z.number(),
          costUSD: z.number(),
          costDisplay: z.string(),
          costKind: usageCostKind().optional(),
          contextWindow: z.number(),
          maxOutputTokens: z.number(),
        }),
      ),
    })
    .describe('Accumulated cost, duration, code change, and model usage data.'),
)

const ContextCategorySchema = lazySchema(() =>
  z.object({
    name: z.string(),
    tokens: z.number(),
    color: z.string(),
    isDeferred: z.boolean().optional(),
  }),
)

const ContextGridSquareSchema = lazySchema(() =>
  z.object({
    color: z.string(),
    isFilled: z.boolean(),
    categoryName: z.string(),
    tokens: z.number(),
    percentage: z.number(),
    squareFullness: z.number(),
  }),
)

export const SDKControlGetContextUsageResponseSchema = lazySchema(() =>
  z
    .object({
      categories: z.array(ContextCategorySchema()),
      totalTokens: z.number(),
      maxTokens: z.number(),
      rawMaxTokens: z.number(),
      percentage: z.number(),
      gridRows: z.array(z.array(ContextGridSquareSchema())),
      model: z.string(),
      memoryFiles: z.array(
        z.object({
          path: z.string(),
          type: z.string(),
          tokens: z.number(),
        }),
      ),
      mcpTools: z.array(
        z.object({
          name: z.string(),
          serverName: z.string(),
          tokens: z.number(),
          isLoaded: z.boolean().optional(),
        }),
      ),
      deferredBuiltinTools: z
        .array(
          z.object({
            name: z.string(),
            tokens: z.number(),
            isLoaded: z.boolean(),
          }),
        )
        .optional(),
      systemTools: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      systemPromptSections: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      agents: z.array(
        z.object({
          agentType: z.string(),
          source: z.string(),
          tokens: z.number(),
        }),
      ),
      slashCommands: z
        .object({
          totalCommands: z.number(),
          includedCommands: z.number(),
          tokens: z.number(),
        })
        .optional(),
      skills: z
        .object({
          totalSkills: z.number(),
          includedSkills: z.number(),
          tokens: z.number(),
          skillFrontmatter: z.array(
            z.object({
              name: z.string(),
              source: z.string(),
              tokens: z.number(),
            }),
          ),
        })
        .optional(),
      autoCompactThreshold: z.number().optional(),
      isAutoCompactEnabled: z.boolean(),
      messageBreakdown: z
        .object({
          toolCallTokens: z.number(),
          toolResultTokens: z.number(),
          attachmentTokens: z.number(),
          assistantMessageTokens: z.number(),
          userMessageTokens: z.number(),
          toolCallsByType: z.array(
            z.object({
              name: z.string(),
              callTokens: z.number(),
              resultTokens: z.number(),
            }),
          ),
          attachmentsByType: z.array(
            z.object({ name: z.string(), tokens: z.number() }),
          ),
        })
        .optional(),
      apiUsage: z
        .object({
          input_tokens: z.number(),
          output_tokens: z.number(),
          cache_creation_input_tokens: z.number(),
          cache_read_input_tokens: z.number(),
        })
        .nullable(),
    })
    .describe(
      'Breakdown of current context window usage by category (system prompt, tools, messages, etc.).',
    ),
)

export const SDKControlRewindFilesRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('rewind_files'),
      user_message_id: z.string(),
      dry_run: z.boolean().optional(),
    })
    .describe('Rewinds file changes made since a specific user message.'),
)

export const SDKControlRewindFilesResponseSchema = lazySchema(() =>
  z
    .object({
      canRewind: z.boolean(),
      error: z.string().optional(),
      filesChanged: z.array(z.string()).optional(),
      insertions: z.number().optional(),
      deletions: z.number().optional(),
    })
    .describe('Result of a rewindFiles operation.'),
)

export const SDKControlCancelAsyncMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('cancel_async_message'),
      message_uuid: z.string(),
    })
    .describe(
      'Drops a pending async user message from the command queue by uuid. No-op if already dequeued for execution.',
    ),
)

export const SDKControlCancelAsyncMessageResponseSchema = lazySchema(() =>
  z
    .object({
      cancelled: z.boolean(),
    })
    .describe(
      'Result of a cancel_async_message operation. cancelled=false means the message was not in the queue (already dequeued or never enqueued).',
    ),
)

export const SDKControlSeedReadStateRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('seed_read_state'),
      path: z.string(),
      mtime: z.number(),
    })
    .describe(
      'Seeds the readFileState cache with a path+mtime entry. Use when a prior Read was removed from context (e.g. by snip) so Edit validation would fail despite the client having observed the Read. The mtime lets the CLI detect if the file changed since the seeded Read — same staleness check as the normal path.',
    ),
)

export const SDKHookCallbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('hook_callback'),
      callback_id: z.string(),
      input: HookInputSchema(),
      tool_use_id: z.string().optional(),
    })
    .describe('Delivers a hook callback with its input data.'),
)

export const SDKControlMcpMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_message'),
      server_name: z.string(),
      message: requiredPayload(JSONRPCMessagePlaceholder()),
    })
    .describe('Sends a JSON-RPC message to a specific MCP server.'),
)

export const SDKControlMcpMessageResponseSchema = lazySchema(() =>
  z.object({
    mcp_response: requiredPayload(JSONRPCMessagePlaceholder()),
  }),
)

export const SDKControlMcpSetServersRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_set_servers'),
      servers: z.record(z.string(), McpServerConfigForProcessTransportSchema()),
      /** The desktop can change its private bridge without replacing SDK or plugin servers. */
      scope: z.literal('echoflow-browser').optional(),
    })
    .describe('Replaces the set of dynamically managed MCP servers.'),
)

export const SDKControlMcpSetServersResponseSchema = lazySchema(() =>
  z
    .object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      errors: z.record(z.string(), z.string()),
    })
    .describe(
      'Result of replacing the set of dynamically managed MCP servers.',
    ),
)

export const SDKControlReloadPluginsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('reload_plugins'),
    })
    .describe(
      'Reloads plugins from disk and returns the refreshed session components.',
    ),
)

export const SDKControlReloadPluginsResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      plugins: z.array(
        z.object({
          name: z.string(),
          path: z.string(),
          source: z.string().optional(),
        }),
      ),
      mcpServers: z.array(McpServerStatusSchema()),
      error_count: z.number(),
    })
    .describe(
      'Refreshed commands, agents, plugins, and MCP server status after reload.',
    ),
)

export const SDKControlMcpReconnectRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_reconnect'),
      serverName: z.string(),
    })
    .describe('Reconnects a disconnected or failed MCP server.'),
)

export const SDKControlMcpToggleRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_toggle'),
      serverName: z.string(),
      enabled: z.boolean(),
      alreadyPersisted: z.boolean().optional(),
    })
    .describe('Enables or disables an MCP server.'),
)


export const SDKControlStopTaskRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('stop_task'),
      task_id: z.string(),
    })
    .describe('Stops a running task.'),
)

export const SDKControlSendAgentMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('send_agent_message'),
      agent_id: z.string().min(1),
      content: z.string().min(1),
    })
    .describe('Queues a follow-up message for an existing subagent, resuming it when necessary.'),
)

export const SDKControlSideQuestionRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('side_question'),
    question_id: z.uuid().optional(),
    question: z.string().trim().min(1).max(16_000),
    history: z.array(z.object({
      question: z.string().trim().min(1).max(16_000),
      response: z.string().min(1).max(64_000),
    })).max(20).optional(),
  }),
)

export const SDKControlCancelSideQuestionRequestSchema = lazySchema(() =>
  z.object({ subtype: z.literal('cancel_side_question'), question_id: z.uuid() }),
)

export const SDKControlOptimizePromptRequestSchema = lazySchema(() =>
  z.strictObject({
    subtype: z.literal('optimize_prompt'),
    request_id: z.uuid(),
    prompt: z.string().trim().min(1).max(PROMPT_OPTIMIZE_MAX_CHARS),
  }),
)

export const SDKControlCancelOptimizePromptRequestSchema = lazySchema(() =>
  z.strictObject({ subtype: z.literal('cancel_optimize_prompt'), request_id: z.uuid() }),
)

export const SDKControlApplyFlagSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('apply_flag_settings'),
      settings: z.record(z.string(), z.unknown()),
    })
    .describe(
      'Merges the provided settings into the flag settings layer, updating the active configuration.',
    ),
)

export const SDKControlGetSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_settings'),
    })
    .describe(
      'Returns the effective merged settings and the raw per-source settings.',
    ),
)

export const SDKControlGetSettingsResponseSchema = lazySchema(() =>
  z
    .object({
      effective: z.record(z.string(), z.unknown()),
      sources: z
        .array(
          z.object({
            source: z.enum([
              'userSettings',
              'projectSettings',
              'localSettings',
              'flagSettings',
              'policySettings',
            ]),
            settings: z.record(z.string(), z.unknown()),
          }),
        )
        .describe(
          'Ordered low-to-high priority — later entries override earlier ones.',
        ),
      applied: z
        .object({
          model: z.string(),
          // String levels only — numeric effort is ant-only and the
          // Zod→proto generator can't emit enum∪number unions.
          effort: z.enum(MODEL_REASONING_EFFORTS).nullable(),
        })
        .optional()
        .describe(
          'Runtime-resolved values after env overrides, session state, and model-specific defaults are applied. Unlike `effective` (disk merge), these reflect what will actually be sent to the API.',
        ),
    })
    .describe(
      'Effective merged settings plus raw per-source settings in merge order.',
    ),
)

export const SDKControlElicitationRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('elicitation'),
      mcp_server_name: z.string(),
      message: z.string(),
      mode: z.enum(['form', 'url']).optional(),
      url: z.string().optional(),
      elicitation_id: z.string().optional(),
      requested_schema: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'Requests the SDK consumer to handle an MCP elicitation (user input request).',
    ),
)

export const SDKControlElicitationResponseSchema = lazySchema(() =>
  ElicitResultSchema.describe('Response from the SDK consumer for an elicitation request.'),
)


// ============================================================================
// Control Request/Response Wrappers
// ============================================================================

export const SDKControlRequestInnerSchema = lazySchema(() =>
  z.union([
    z.object({ subtype: z.literal('team_runtime_snapshot'), team_name: z.string().min(1), created_at: z.number() }),
    z.object({ subtype: z.literal('team_runtime_ended'), team_name: z.string().min(1) }),
    z.object({ subtype: z.literal('team_plan_pause') }),
    sessionMessageInputSchema,
    scheduledTaskMessageInputSchema,
    SDKControlInterruptRequestSchema(),
    SDKControlPermissionRequestSchema(),
    SDKControlInitializeRequestSchema(),
    SDKControlSetPermissionModeRequestSchema(),
    SDKControlSetComputerUseApprovalTokenRequestSchema(),
    SDKControlSetModelRequestSchema(),
    SDKControlSetMaxThinkingTokensRequestSchema(),
    SDKControlSetPromptSuggestionsRequestSchema(),
    SDKControlMcpStatusRequestSchema(),
    SDKControlGetContextUsageRequestSchema(),
    SDKControlGetSessionUsageRequestSchema(),
    SDKHookCallbackRequestSchema(),
    SDKControlMcpMessageRequestSchema(),
    SDKControlRewindFilesRequestSchema(),
    SDKControlCancelAsyncMessageRequestSchema(),
    SDKControlSeedReadStateRequestSchema(),
    SDKControlMcpSetServersRequestSchema(),
    SDKControlReloadPluginsRequestSchema(),
    SDKControlMcpReconnectRequestSchema(),
    SDKControlMcpToggleRequestSchema(),
    z.object({ subtype: z.literal('channel_enable'), serverName: z.string() }),
    z.object({ subtype: z.literal('mcp_authenticate'), serverName: z.string() }),
    z.object({ subtype: z.literal('mcp_clear_auth'), serverName: z.string() }),
    z.object({
      subtype: z.literal('mcp_oauth_callback_url'),
      serverName: z.string(),
      callbackUrl: z.string(),
    }),
    z.object({ subtype: z.literal('claude_authenticate'), loginWithClaudeAi: z.boolean().optional() }),
    z.object({
      subtype: z.literal('claude_oauth_callback'),
      authorizationCode: z.string(),
      state: z.string(),
    }),
    z.object({ subtype: z.literal('claude_oauth_wait_for_completion') }),
    z.object({
      subtype: z.literal('generate_session_title'),
      description: z.string(),
      persist: z.boolean().optional(),
    }),
    z.object({ subtype: z.literal('remote_control'), enabled: z.boolean() }),
    SDKControlStopTaskRequestSchema(),
    SDKControlSendAgentMessageRequestSchema(),
    SDKControlSideQuestionRequestSchema(),
    SDKControlCancelSideQuestionRequestSchema(),
    SDKControlOptimizePromptRequestSchema(),
    SDKControlCancelOptimizePromptRequestSchema(),
    SDKControlApplyFlagSettingsRequestSchema(),
    SDKControlGetSettingsRequestSchema(),
    SDKControlElicitationRequestSchema(),
  ]),
)

// Replayed controls carry a transport ID separate from request_id. Older
// peers omit it or use an opaque string instead of a canonical UUID.
const controlUuid = lazySchema(() => UUIDPlaceholder().regex(/\S/).optional())
const controlRequestId = lazySchema(() => z.string().regex(/\S/))

// Without strictNullChecks Zod infers union-valued object fields as optional.
// Keep the same validator and its exact input/output, including required payloads.
function requiredPayload<Output, Input>(schema: z.ZodType<Output, Input>) {
  return schema
}

export const SDKControlRequestSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_request'),
    uuid: controlUuid(),
    request_id: controlRequestId(),
    request: requiredPayload(SDKControlRequestInnerSchema()),
  }),
)

export const ControlResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('success'),
    request_id: controlRequestId(),
    response: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const ControlErrorResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('error'),
    request_id: controlRequestId(),
    error: z.string(),
    pending_permission_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
  }),
)

export const SDKControlResponseSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_response'),
    uuid: controlUuid(),
    response: requiredPayload(
      z.union([ControlResponseSchema(), ControlErrorResponseSchema()]),
    ),
  }),
)

export const SDKControlCancelRequestSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('control_cancel_request'),
      uuid: controlUuid(),
      request_id: controlRequestId(),
    })
    .describe('Cancels a currently open control request.'),
)

export const SDKKeepAliveMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('keep_alive'),
      uuid: controlUuid(),
    })
    .describe('Keep-alive message to maintain WebSocket connection.'),
)

export const SDKUpdateEnvironmentVariablesMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('update_environment_variables'),
      variables: z.record(z.string(), z.string()),
    })
    .describe('Updates environment variables at runtime.'),
)

// ============================================================================
// Aggregate Message Types
// ============================================================================

export const SDKSessionMessageReceiptSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('session_message_receipt'),
    message_id: z.string(),
    source_uuid: z.string(),
    status: z.literal('consumed'),
    duplicate: z.boolean(),
    session_id: z.string(),
    uuid: z.string(),
  }),
)

const agentEventSchema = lazySchema(() => {
  const id = z.string().regex(/\S/)
  const envelope = { type: z.literal('system'), uuid: id, session_id: id }
  const run = z.strictObject({
    ...envelope,
    subtype: z.literal('agent_run_message'),
    run_agent_id: id,
    stream_id: id,
    target_agent_id: id,
    target_agent_scope_id: id.optional(),
  })
  // runAgent forwards raw query events before SDK normalization. Preserve
  // provider fields and metadata without requiring a second SDK envelope.
  const message = z.union([
    z.looseObject({
      type: z.literal('stream_event'),
      event: z.looseObject({ type: z.string() }),
    }),
    z.looseObject({
      type: z.enum(['assistant', 'user']),
      message: z.looseObject({
        content: requiredPayload(z.union([z.string(), z.array(z.unknown())])),
      }),
    }),
    z.looseObject({
      type: z.literal('system'),
      subtype: z.literal('streaming_fallback'),
      cause: z.string(),
    }),
    z.looseObject({
      type: z.literal('system'),
      subtype: z.literal('api_retry'),
      attempt: z.number(),
      max_retries: z.number(),
      retry_delay_ms: z.number(),
    }),
  ])
  const toolPayload = requiredPayload(z.unknown().nonoptional())
  const activity = z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('tool_use'),
      tool_use_id: id,
      tool_name: id,
      input: toolPayload,
    }),
    z.strictObject({
      kind: z.literal('tool_result'),
      tool_use_id: id,
      content: toolPayload,
      is_error: z.boolean(),
    }),
  ])
  return z.union([
    run.extend({ event_kind: z.literal('message'), message: requiredPayload(message) }),
    run.extend({ event_kind: z.literal('error'), error: z.string() }),
    run.extend({ event_kind: z.literal('complete') }),
    run.extend({ event_kind: z.literal('cancelled') }),
    z.strictObject({
      ...envelope,
      subtype: z.literal('agent_tool_activity'),
      task_id: id,
      tool_use_id: id,
      owner_agent_id: id.optional(),
      activity: requiredPayload(activity),
    }),
  ])
})

export const StdoutMessageSchema = lazySchema(() =>
  z.union([
    z.object({
      type: z.literal('system'),
      subtype: z.literal('memory_saved'),
      timestamp: z.string().optional(),
      writtenPaths: z.array(z.string().min(1)).min(1),
      teamCount: z.number().int().nonnegative().optional(),
      verb: z.enum(['Saved', 'Improved']).optional(),
      session_id: z.string(),
      uuid: UUIDPlaceholder(),
    }),
    z.object({ type: z.literal('system'), subtype: z.literal('input_turn_start'), message_uuids: z.array(z.string()), session_id: z.string(), uuid: z.string() }),
    z.object({
      type: z.literal('system'),
      subtype: z.literal('bridge_state'),
      state: z.enum(['ready', 'connected', 'reconnecting', 'failed']),
      detail: z.string().optional(),
      session_id: z.string(),
      uuid: UUIDPlaceholder(),
    }),
    SDKSessionMessageReceiptSchema(),
    agentEventSchema(),
    SDKMessageSchema(),
    // The desktop waits for the CLI's confirmation of a classifier mode change.
    SDKStatusMessageSchema().extend({ permissionMode: externalPermissionModeSchema() }),
    SDKSystemMessageSchema().extend({ permissionMode: externalPermissionModeSchema() }),
    SDKStreamlinedTextMessageSchema(),
    SDKStreamlinedToolUseSummaryMessageSchema(),
    SDKPostTurnSummaryMessageSchema(),
    SDKControlResponseSchema(),
    SDKControlRequestSchema(),
    SDKControlCancelRequestSchema(),
    SDKKeepAliveMessageSchema(),
  ]),
)

// These commands are only received by the CLI and cannot be pending approvals.
export const StdinOnlyControlRequestInnerSchema = lazySchema(() =>
  z.union([
    z.object({ subtype: z.literal('end_session'), reason: z.string().optional() }),
    z.object({ subtype: z.literal('set_proactive'), enabled: z.boolean() }),
  ]),
)

export const StdinOnlyControlRequestSchema = lazySchema(() =>
  SDKControlRequestSchema().extend({
    request: requiredPayload(StdinOnlyControlRequestInnerSchema()),
  }),
)

export const StdinMessageSchema = lazySchema(() =>
  z.union([
    SDKUserMessageSchema(),
    SDKControlRequestSchema(),
    // Session policy still gates classifier modes in the CLI handler.
    SDKControlRequestSchema().extend({
      request: SDKControlSetPermissionModeRequestSchema().extend({
        mode: externalPermissionModeSchema(),
      }),
    }),
    StdinOnlyControlRequestSchema(),
    SDKControlResponseSchema(),
    SDKKeepAliveMessageSchema(),
    SDKUpdateEnvironmentVariablesMessageSchema(),
  ]),
)
