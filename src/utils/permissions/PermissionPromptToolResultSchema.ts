import type { Tool, ToolUseContext } from 'src/Tool.js'
import z from 'zod/v4'
import { logForDebugging } from '../debug.js'
import { lazySchema } from '../lazySchema.js'
import type {
  PermissionDecision,
  PermissionDecisionReason,
} from './PermissionResult.js'
import { persistAndApplyPermissionUpdates } from './PermissionUpdate.js'
import { permissionContentBlocksSchema, permissionUpdateSchema } from './PermissionUpdateSchema.js'

export const inputSchema = lazySchema(() =>
  z.object({
    tool_name: z
      .string()
      .describe('The name of the tool requesting permission'),
    input: z.record(z.string(), z.unknown()).describe('The input for the tool'),
    tool_use_id: z
      .string()
      .optional()
      .describe('The unique tool use request ID'),
  }),
)

export type Input = z.infer<ReturnType<typeof inputSchema>>

// Zod schema for permission results
// This schema is used to validate the MCP permission prompt tool
// so we maintain it as a subset of the real PermissionDecision type

// Matches PermissionDecisionClassificationSchema in entrypoints/sdk/coreSchemas.ts.
// Malformed values fall through to undefined (same pattern as updatedPermissions
// below) so a bad string from the SDK host doesn't reject the whole decision.
const decisionClassificationField = lazySchema(() =>
  z
    .enum(['user_temporary', 'user_permanent', 'user_reject'])
    .optional()
    .catch(undefined),
)

const PermissionAllowResultSchema = lazySchema(() => {
  const updatesSchema = z.array(permissionUpdateSchema()).optional()
  return z.object({
    behavior: z.literal('allow'),
    updatedInput: z.record(z.string(), z.unknown()),
    contentBlocks: permissionContentBlocksSchema().optional(),
    updatedPermissions: z.unknown().optional(),
    toolUseID: z.string().optional(),
    decisionClassification: decisionClassificationField(),
  }).transform(({ updatedPermissions, ...result }) => {
    // An omitted update may represent a host cache hit. A malformed update
    // still allows this call (anthropics/claude-code#29440), but confirms no grant.
    const updates = updatesSchema.safeParse(updatedPermissions)
    if (!updates.success) {
      logForDebugging(
        `Malformed updatedPermissions from SDK host ignored: ${updates.error.issues[0]?.message ?? 'unknown'}`,
        { level: 'warn' },
      )
      if (result.decisionClassification === 'user_permanent') {
        result.decisionClassification = 'user_temporary'
      }
    }
    return {
      ...result,
      ...(updatedPermissions !== undefined && { updatedPermissions: updates.data }),
    }
  })
})

const PermissionDenyResultSchema = lazySchema(() =>
  z.object({
    behavior: z.literal('deny'),
    message: z.string(),
    contentBlocks: permissionContentBlocksSchema().optional(),
    interrupt: z.boolean().optional(),
    toolUseID: z.string().optional(),
    decisionClassification: decisionClassificationField(),
  }),
)

export const outputSchema = lazySchema(() =>
  z.union([PermissionAllowResultSchema(), PermissionDenyResultSchema()]),
)

export type Output = z.infer<ReturnType<typeof outputSchema>>

/**
 * Normalizes the result of a permission prompt tool to a PermissionDecision.
 */
export function permissionPromptToolResultToPermissionDecision(
  result: Output,
  tool: Tool,
  input: { [key: string]: unknown },
  toolUseContext: ToolUseContext,
): PermissionDecision {
  if (result.behavior === 'allow' && result.updatedPermissions?.length) {
    const { confirmed, failed } = persistAndApplyPermissionUpdates(
      toolUseContext, result.updatedPermissions,
    )
    if (failed) {
      // The SDK host supplies the classification used by tool_decision. Keep
      // its original response intact and report only confirmed updates.
      result = {
        ...result,
        updatedPermissions: confirmed,
        decisionClassification: result.decisionClassification === 'user_permanent'
          ? 'user_temporary'
          : result.decisionClassification,
      }
    }
  }
  // Keep attachment bytes and image source paths out of permission diagnostics.
  const toolResult = { ...result }
  delete toolResult.contentBlocks
  const decisionReason: PermissionDecisionReason = {
    type: 'permissionPromptTool',
    permissionPromptToolName: tool.name,
    toolResult,
  }
  if (result.behavior === 'allow') {
    // Mobile clients responding from a push notification don't have the
    // original tool input, so they send `{}` to satisfy the schema. Treat an
    // empty object as "use original" so the tool doesn't run with no args.
    const updatedInput =
      Object.keys(result.updatedInput).length > 0 ? result.updatedInput : input
    return {
      ...result,
      updatedInput,
      decisionReason,
    }
  } else if (result.behavior === 'deny' && result.interrupt) {
    logForDebugging(
      `SDK permission prompt deny+interrupt: tool=${tool.name} message=${result.message}`,
    )
    toolUseContext.abortController.abort()
  }
  return {
    ...result,
    decisionReason,
  }
}
