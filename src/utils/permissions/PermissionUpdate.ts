import { isDeepStrictEqual } from 'node:util'
import { posix } from 'path'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
// Types extracted to src/types/permissions.ts to break import cycles
import type {
  AdditionalWorkingDirectory,
  WorkingDirectorySource,
} from '../../types/permissions.js'
import { logForDebugging } from '../debug.js'
import type { EditableSettingSource } from '../settings/constants.js'
import { validatePermissionRule } from '../settings/permissionValidation.js'
import { updateSettingsForSource } from '../settings/settings.js'
import { jsonStringify } from '../slowOperations.js'
import { toPosixPath } from './filesystem.js'
import type { PermissionRuleValue } from './PermissionRule.js'
import type {
  PermissionUpdate,
  PermissionUpdateDestination,
} from './PermissionUpdateSchema.js'
import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from './permissionRuleParser.js'
// permissionSetup imports applyPermissionUpdate back. ESM keeps this binding
// live; Bun's require interop can retain incomplete exports from the cycle.
import {
  isAutoModeGateEnabled,
  isBypassPermissionsModeDisabled,
  transitionPermissionMode,
} from './permissionSetup.js'
import { shouldAllowManagedPermissionRulesOnly } from './permissionsLoader.js'

// Re-export for backwards compatibility
export type { AdditionalWorkingDirectory, WorkingDirectorySource }

export function extractRules(
  updates: PermissionUpdate[] | undefined,
): PermissionRuleValue[] {
  if (!updates) return []

  return updates.flatMap(update => {
    switch (update.type) {
      case 'addRules':
        return update.rules
      default:
        return []
    }
  })
}

export function hasRules(updates: PermissionUpdate[] | undefined): boolean {
  return extractRules(updates).length > 0
}

function canonicalRule(entry: string): string {
  return permissionRuleValueToString(permissionRuleValueFromString(entry))
}

/**
 * Applies a single permission update to the context and returns the updated context
 * @param context The current permission context
 * @param update The permission update to apply
 * @returns The updated permission context
 */
export function applyPermissionUpdate(
  context: ToolPermissionContext,
  update: PermissionUpdate,
): ToolPermissionContext {
  switch (update.type) {
    case 'setMode': {
      logForDebugging(
        `Applying permission update: Setting mode to '${update.mode}'`,
      )
      // Same gate the CLI applies to its own mode switches: a session that
      // cannot use bypassPermissions (launched without the capability, or the
      // org policy disables it) must not get it through a permission update
      // either. Drops the mode change; the rest of the batch still applies.
      if (
        update.mode === 'bypassPermissions' &&
        !context.isBypassPermissionsModeAvailable
      ) {
        logForDebugging(
          'Ignoring permission update: bypassPermissions is not available in this session',
          { level: 'warn' },
        )
        return context
      }
      // Changing modes is not just a field write: leaving plan mode sets the
      // exit attachments and undoes what entering it stashed (auto-mode state,
      // rules stripped on the way in). The CLI's own switches run that
      // transition in handleSetPermissionMode; a mode arriving through an
      // update — the plan-approval dialog, a host, an edit suggestion — used to
      // skip it and leave a half-applied plan exit behind.
      return {
        ...transitionPermissionMode(
          context.mode,
          update.mode,
          context,
        ),
        mode: update.mode,
      }
    }

    case 'addRules': {
      const ruleStrings = update.rules.map(rule =>
        permissionRuleValueToString(rule),
      )
      logForDebugging(
        `Applying permission update: Adding ${update.rules.length} ${update.behavior} rule(s) to destination '${update.destination}': ${jsonStringify(ruleStrings)}`,
      )

      // Determine which collection to update based on behavior
      const ruleKind =
        update.behavior === 'allow'
          ? 'alwaysAllowRules'
          : update.behavior === 'deny'
            ? 'alwaysDenyRules'
            : 'alwaysAskRules'

      return {
        ...context,
        [ruleKind]: {
          ...context[ruleKind],
          [update.destination]: [
            ...(context[ruleKind][update.destination] || []),
            ...ruleStrings,
          ],
        },
      }
    }

    case 'replaceRules': {
      const ruleStrings = update.rules.map(rule =>
        permissionRuleValueToString(rule),
      )
      logForDebugging(
        `Replacing all ${update.behavior} rules for destination '${update.destination}' with ${update.rules.length} rule(s): ${jsonStringify(ruleStrings)}`,
      )

      // Determine which collection to update based on behavior
      const ruleKind =
        update.behavior === 'allow'
          ? 'alwaysAllowRules'
          : update.behavior === 'deny'
            ? 'alwaysDenyRules'
            : 'alwaysAskRules'

      return {
        ...context,
        [ruleKind]: {
          ...context[ruleKind],
          [update.destination]: ruleStrings, // Replace all rules for this source
        },
      }
    }

    case 'addDirectories': {
      logForDebugging(
        `Applying permission update: Adding ${update.directories.length} director${update.directories.length === 1 ? 'y' : 'ies'} with destination '${update.destination}': ${jsonStringify(update.directories)}`,
      )
      const newAdditionalDirs = new Map(context.additionalWorkingDirectories)
      for (const directory of update.directories) {
        newAdditionalDirs.set(directory, {
          path: directory,
          source: update.destination,
        })
      }
      return {
        ...context,
        additionalWorkingDirectories: newAdditionalDirs,
      }
    }

    case 'removeRules': {
      const ruleStrings = update.rules.map(rule =>
        permissionRuleValueToString(rule),
      )
      logForDebugging(
        `Applying permission update: Removing ${update.rules.length} ${update.behavior} rule(s) from source '${update.destination}': ${jsonStringify(ruleStrings)}`,
      )

      // Determine which collection to update based on behavior
      const ruleKind =
        update.behavior === 'allow'
          ? 'alwaysAllowRules'
          : update.behavior === 'deny'
            ? 'alwaysDenyRules'
            : 'alwaysAskRules'

      // A host may revoke TaskStop under its old KillShell name or vice versa.
      // Only expand matches for revocations of grants, never for restrictions.
      const existingRules = context[ruleKind][update.destination] || []
      const key = (entry: string) => update.behavior === 'allow' ? canonicalRule(entry) : entry
      const rulesToRemove = new Set(ruleStrings.map(key))
      const filteredRules = existingRules.filter(
        rule => !rulesToRemove.has(key(rule)),
      )

      return {
        ...context,
        [ruleKind]: {
          ...context[ruleKind],
          [update.destination]: filteredRules,
        },
      }
    }

    case 'removeDirectories': {
      logForDebugging(
        `Applying permission update: Removing ${update.directories.length} director${update.directories.length === 1 ? 'y' : 'ies'}: ${jsonStringify(update.directories)}`,
      )
      const newAdditionalDirs = new Map(context.additionalWorkingDirectories)
      for (const directory of update.directories) {
        newAdditionalDirs.delete(directory)
      }
      return {
        ...context,
        additionalWorkingDirectories: newAdditionalDirs,
      }
    }

    default:
      return context
  }
}

/**
 * Applies multiple permission updates to the context and returns the updated context
 * @param context The current permission context
 * @param updates The permission updates to apply
 * @returns The updated permission context
 */
export function applyPermissionUpdates(
  context: ToolPermissionContext,
  updates: PermissionUpdate[],
): ToolPermissionContext {
  let updatedContext = context
  for (const update of updates) {
    updatedContext = applyPermissionUpdate(updatedContext, update)
  }

  return updatedContext
}

export function supportsPersistence(
  destination: PermissionUpdateDestination,
): destination is EditableSettingSource {
  return (
    destination === 'localSettings' ||
    destination === 'userSettings' ||
    destination === 'projectSettings'
  )
}

type PersistenceStatus = 'saved' | 'unchanged' | 'failed'
type PersistenceResults = Partial<Record<PermissionUpdateDestination, PersistenceStatus>>

// Edit only the requested field in the writer's private snapshot. The validated
// read cache may predate another writer or omit rows the current reader skips.
function editPermissions(
  permissions: Record<string, unknown>,
  update: PermissionUpdate,
): boolean {
  if (update.type === 'setMode') {
    permissions.defaultMode = update.mode
    return true
  }

  const isRule = 'rules' in update
  const field = isRule ? update.behavior : 'additionalDirectories'
  const { [field]: entries = [] } = permissions
  if (!Array.isArray(entries)) return false
  const values = isRule
    ? update.rules.map(permissionRuleValueToString)
    : update.directories

  // A replacement containing an unreadable deny rule would drop a restriction
  // on the next load, even if the settings file itself was written successfully.
  if (isRule && !values.every(value => validatePermissionRule(value).valid)) {
    return false
  }
  if (update.type === 'replaceRules') {
    permissions[field] = values
    return true
  }

  function entryKey(entry: unknown): string | undefined {
    if (typeof entry !== 'string') return undefined
    if (!isRule) return entry
    if (!validatePermissionRule(entry).valid) return undefined
    return canonicalRule(entry)
  }

  const revoked = update.type === 'removeRules' && update.behavior === 'allow'
  const requested = new Set(revoked ? values.map(canonicalRule) : values)
  if (update.type === 'removeRules' || update.type === 'removeDirectories') {
    if (!entries.length) return true
    permissions[field] = entries.filter(entry => {
      const key = entryKey(entry)
      return key === undefined || !requested.has(key)
    })
    return true
  }

  for (const entry of entries) {
    const key = entryKey(entry)
    if (key !== undefined) requested.delete(key)
  }
  if (requested.size) permissions[field] = [...entries, ...requested]
  return true
}

function persistPermissionSource(
  source: EditableSettingSource,
  updates: PermissionUpdate[],
): PersistenceStatus {
  try {
    if (
      updates.some(update => update.type === 'addRules' ||
        (update.type === 'replaceRules' && update.rules.length > 0)) &&
      shouldAllowManagedPermissionRulesOnly()
    ) {
      return 'failed'
    }

    let status: PersistenceStatus = 'failed'
    const { error } = updateSettingsForSource(source, current => {
      const { permissions: original = {} } = current
      if (!original || typeof original !== 'object' || Array.isArray(original)) {
        return false
      }
      const permissions: Record<string, unknown> = { ...original }
      for (const update of updates) {
        if (!editPermissions(permissions, update)) return false
      }
      if (isDeepStrictEqual(original, permissions)) {
        status = 'unchanged'
        return false
      }
      current.permissions = permissions
      status = 'saved'
      return true
    })
    // The file may still fail to publish after the edit callback has run.
    return error ? 'failed' : status
  } catch {
    // An approval may already have been consumed by the local or remote caller.
    return 'failed'
  }
}

/** In-memory destinations have no persistence receipt. */
export function persistPermissionUpdate(
  update: PermissionUpdate,
): PersistenceStatus | void {
  return persistPermissionUpdates([update])[update.destination]
}

/**
 * Publish each settings source once, in update order within that source.
 * Report failures separately from the decision for the current tool call.
 */
export function persistPermissionUpdates(
  updates: PermissionUpdate[],
): PersistenceResults {
  const results: PersistenceResults = {}
  const groups = Map.groupBy(updates, update => update.destination)
  for (const [source, group] of groups) {
    if (!supportsPersistence(source)) continue
    results[source] = persistPermissionSource(source, group)
    if (results[source] === 'failed') {
      logForDebugging(`Failed to persist permission updates to ${source}`, {
        level: 'warn',
      })
    }
  }
  return results
}

// A failed write cannot grant access to a later call. Keep the restrictive
// half of a replacement even when the old rules are still on disk.
function applyFailedUpdate(
  context: ToolPermissionContext,
  update: PermissionUpdate,
): ToolPermissionContext {
  switch (update.type) {
    case 'addRules':
      return update.behavior === 'allow' ? context : applyPermissionUpdate(context, update)
    case 'removeRules':
      return update.behavior === 'allow' ? applyPermissionUpdate(context, update) : context
    case 'replaceRules': {
      const collection = {
        allow: 'alwaysAllowRules',
        deny: 'alwaysDenyRules',
        ask: 'alwaysAskRules',
      } as const
      const key = collection[update.behavior]
      const previous = context[key][update.destination] ?? []
      const requested = new Set(update.rules.map(permissionRuleValueToString))
      const rules = update.behavior === 'allow'
        ? previous.filter(rule => requested.has(rule))
        : [...new Set([...previous, ...requested])]
      return {
        ...context,
        [key]: { ...context[key], [update.destination]: rules },
      }
    }
    case 'removeDirectories':
      return applyPermissionUpdate(context, {
        ...update,
        directories: update.directories.filter(path =>
          context.additionalWorkingDirectories.get(path)?.source === update.destination,
        ),
      })
    case 'addDirectories':
    case 'setMode':
      return context
  }
}

// A mode the session cannot enter must not become the next session's default.
function canApplyUpdate(toolUseContext: ToolUseContext, update: PermissionUpdate): boolean {
  if (update.type !== 'setMode') return true
  if (update.mode === 'bypassPermissions') {
    return toolUseContext.getAppState().toolPermissionContext.isBypassPermissionsModeAvailable &&
      !isBypassPermissionsModeDisabled()
  }
  return update.mode !== 'auto' || isAutoModeGateEnabled()
}

/** Mailbox workers can save choices without owning the leader's session. */
export function persistApprovedPermissionUpdates(
  toolUseContext: ToolUseContext,
  updates: PermissionUpdate[],
) {
  const eligible = updates.filter(update => canApplyUpdate(toolUseContext, update))
  return { eligible, receipts: persistPermissionUpdates(eligible) }
}

/** Persist once, outside state updaters. The current approval is already final. */
export function persistAndApplyPermissionUpdates(
  toolUseContext: ToolUseContext,
  updates: PermissionUpdate[],
  setToolPermissionContext?: (next: ToolPermissionContext) => void,
) {
  const { eligible, receipts } = persistApprovedPermissionUpdates(toolUseContext, updates)
  const confirmed = eligible.filter(update => receipts[update.destination] !== 'failed')
  const failed = confirmed.length !== updates.length
  // 'unchanged' also confirms an already durable grant. A partial write
  // cannot confirm the user's whole choice as permanent.
  const permanent = !failed && Object.keys(receipts).length > 0

  function apply(current: ToolPermissionContext) {
    let next = current
    for (const update of eligible) {
      next = receipts[update.destination] === 'failed'
        ? applyFailedUpdate(next, update)
        : applyPermissionUpdate(next, update)
    }
    return next
  }

  if (eligible.length && setToolPermissionContext) {
    const current = toolUseContext.getAppState().toolPermissionContext
    const next = apply(current)
    if (next !== current) setToolPermissionContext(next)
  } else if (eligible.length) {
    toolUseContext.setAppState(prev => {
      const next = apply(prev.toolPermissionContext)
      return next === prev.toolPermissionContext ? prev : { ...prev, toolPermissionContext: next }
    })
  }
  return { confirmed, failed, permanent }
}

/**
 * Creates a Read rule suggestion for a directory.
 * @param dirPath The directory path to create a rule for
 * @param destination The destination for the permission rule (defaults to 'session')
 * @returns A PermissionUpdate for a Read rule, or undefined for the root directory
 */
export function createReadRuleSuggestion(
  dirPath: string,
  destination: PermissionUpdateDestination = 'session',
): PermissionUpdate | undefined {
  // Convert to POSIX format for pattern matching (handles Windows internally)
  const pathForPattern = toPosixPath(dirPath)

  // Root directory is too broad to be a reasonable permission target
  if (pathForPattern === '/') {
    return undefined
  }

  // For absolute paths, prepend an extra / to create //path/** pattern
  const ruleContent = posix.isAbsolute(pathForPattern)
    ? `/${pathForPattern}/**`
    : `${pathForPattern}/**`

  return {
    type: 'addRules',
    rules: [
      {
        toolName: 'Read',
        ruleContent,
      },
    ],
    behavior: 'allow',
    destination,
  }
}
