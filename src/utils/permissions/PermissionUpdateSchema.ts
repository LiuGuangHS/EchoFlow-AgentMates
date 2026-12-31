/**
 * Zod schemas for permission updates.
 *
 * This file is intentionally kept minimal with no complex dependencies
 * so it can be safely imported by src/types/hooks.ts without creating
 * circular dependencies.
 */
import z from 'zod/v4'
// Types extracted to src/types/permissions.ts to break import cycles
import type {
  PermissionUpdate,
  PermissionUpdateDestination,
} from '../../types/permissions.js'
import { lazySchema } from '../lazySchema.js'
import { isFilePatternTool } from '../settings/toolValidationConfig.js'
import { externalPermissionModeSchema } from './PermissionMode.js'
import {
  permissionBehaviorSchema,
  permissionRuleValueSchema,
} from './PermissionRule.js'

// Re-export for backwards compatibility
export type { PermissionUpdate, PermissionUpdateDestination }

// Live prompts and replies recovered from the transcript accept the same user
// feedback. Tool calls and tool results must never come from a prompt response.
export const permissionContentBlocksSchema = lazySchema(() =>
  z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({
      type: z.literal('image'),
      source: z.object({
        type: z.literal('base64'),
        media_type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
        data: z.base64().min(1),
      }),
    }),
  ])),
)

/**
 * PermissionUpdateDestination is where a new permission rule should be saved to.
 */
export const permissionUpdateDestinationSchema = lazySchema(() =>
  z.enum([
    // User settings (global)
    'userSettings',
    // Project settings (shared per-directory)
    'projectSettings',
    // Local settings (gitignored)
    'localSettings',
    // In-memory for the current session only
    'session',
    // From the command line arguments
    'cliArg',
  ]),
)

// A suggestion can become an "always allow" rule. Dropping an unfamiliar
// restriction on either the update or a nested rule could broaden that grant.
const suggestedRule = lazySchema(() =>
  z.strictObject(permissionRuleValueSchema().shape).refine(
    ({ toolName, ruleContent }) => {
      if (!isFilePatternTool(toolName)) return true
      const scope = ruleContent?.trim()
      // The rule parser treats a standalone '*' as a tool-wide rule.
      return !!scope && scope !== '*'
    },
    {
      path: ['ruleContent'],
      message: 'File permission suggestions require a path scope',
    },
  ),
)

export function createPermissionUpdateSchema<Mode extends z.ZodType<string>>(
  mode: Mode,
  kind: 'update' | 'suggestion' = 'update',
) {
  const isSuggestion = kind === 'suggestion'
  const object = isSuggestion ? z.strictObject : z.object
  const rules = z.array(isSuggestion ? suggestedRule() : permissionRuleValueSchema())
  const behavior = permissionBehaviorSchema()
  const destination = permissionUpdateDestinationSchema()
  const directories = isSuggestion
    ? z.array(z.string().regex(/\S/)).min(1)
    : z.array(z.string())

  return z.discriminatedUnion('type', [
    object({ type: z.literal('addRules'), rules, behavior, destination }),
    object({ type: z.literal('replaceRules'), rules, behavior, destination }),
    object({ type: z.literal('removeRules'), rules, behavior, destination }),
    object({ type: z.literal('setMode'), mode, destination }),
    object({ type: z.literal('addDirectories'), directories, destination }),
    object({ type: z.literal('removeDirectories'), directories, destination }),
  ])
}

export const permissionUpdateSchema = lazySchema(() =>
  createPermissionUpdateSchema(externalPermissionModeSchema()),
)

export const permissionSuggestionsSchema = lazySchema(() => {
  const suggestion = createPermissionUpdateSchema(externalPermissionModeSchema(), 'suggestion')
  return z.array(suggestion).optional()
})
