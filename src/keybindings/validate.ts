import { parseSlashCommand } from '../utils/slashCommandParsing.js'
import { plural } from '../utils/stringUtils.js'
import {
  chordToComparisonKey,
  chordToString,
  isInvalidAction,
  parseBindings,
  parseChord,
  parseKeystroke,
  splitChord,
} from './parser.js'
import {
  getReservedShortcuts,
  normalizeKeyForComparison,
} from './reservedShortcuts.js'
import { KEYBINDING_CONTEXTS, KeybindingValueSchema } from './schema.js'
import type {
  KeybindingAction,
  KeybindingContextName,
  ParsedBinding,
  ValidatedKeybindingBlock,
} from './types.js'

/**
 * Types of validation issues that can occur with keybindings.
 */
export type KeybindingWarningType =
  | 'parse_error'
  | 'duplicate'
  | 'reserved'
  | 'invalid_context'
  | 'invalid_action'

/**
 * A warning or error about a keybinding configuration issue.
 */
export type KeybindingWarning = {
  type: KeybindingWarningType
  severity: 'error' | 'warning'
  message: string
  key?: string
  context?: string
  action?: string
  suggestion?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Each step needs exactly one main key in addition to any modifiers. */
function validateKeystroke(keystroke: string): KeybindingWarning | null {
  for (const step of splitChord(keystroke)) {
    const parts = step.split('+')
    if (parts.includes('')) {
      return {
        type: 'parse_error',
        severity: 'error',
        message: `Empty key part in "${keystroke}"`,
        key: keystroke,
        suggestion: 'Remove extra "+" characters',
      }
    }
    // Parsing the whole step would silently overwrite an earlier main key.
    const keys = parts.filter(part => parseKeystroke(part).key)
    if (keys.length !== 1) {
      return {
        type: 'parse_error',
        severity: 'error',
        message: `Could not parse keystroke "${keystroke}"`,
        key: keystroke,
      }
    }
  }

  return null
}

function invalidActionWarning(
  key: string,
  action: unknown,
  context: KeybindingContextName | undefined,
): KeybindingWarning {
  if (typeof action !== 'string') {
    return {
      type: 'invalid_action',
      severity: 'error',
      message: `Invalid action for "${key}": must be a string or null`,
      key,
      context,
    }
  }

  const isCommand = action.startsWith('command:')
  return {
    type: 'invalid_action',
    severity: isCommand ? 'warning' : 'error',
    message: isCommand
      ? `Invalid command binding "${action}" for "${key}": command name may only contain alphanumeric characters, colons, hyphens, and underscores`
      : `Unknown action "${action}" for "${key}"`,
    key,
    context,
    action,
  }
}

// Older configs can invoke custom skill names and pass arguments. Keep the
// schema warning and use the same slash input as CommandKeybindingHandlers.
function parseLegacyCommand(value: unknown): KeybindingAction | undefined {
  if (typeof value !== 'string' || !value.startsWith('command:')) return
  const command = value.slice('command:'.length)
  if (parseSlashCommand(`/${command}`)) return `command:${command}`
}

/** Keep valid overrides even when another entry in the block is invalid. */
function validateBlock(
  block: unknown,
  blockIndex: number,
  warnings: KeybindingWarning[],
): ValidatedKeybindingBlock | undefined {
  if (!isRecord(block)) {
    warnings.push({
      type: 'parse_error',
      severity: 'error',
      message: `Keybinding block ${blockIndex + 1} is not an object`,
    })
    return
  }

  const context = KEYBINDING_CONTEXTS.find(name => name === block.context)
  if (typeof block.context !== 'string') {
    warnings.push({
      type: 'parse_error',
      severity: 'error',
      message: `Keybinding block ${blockIndex + 1} missing "context" field`,
    })
  } else if (!context) {
    warnings.push({
      type: 'invalid_context',
      severity: 'error',
      message: `Unknown context "${block.context}"`,
      context: block.context,
      suggestion: `Valid contexts: ${KEYBINDING_CONTEXTS.join(', ')}`,
    })
  }

  if (!isRecord(block.bindings)) {
    warnings.push({
      type: 'parse_error',
      severity: 'error',
      message: `Keybinding block ${blockIndex + 1} requires a "bindings" object`,
      context,
    })
    return
  }

  const bindings: ValidatedKeybindingBlock['bindings'] = {}
  for (const [key, rawAction] of Object.entries(block.bindings)) {
    const keyError = validateKeystroke(key)
    if (keyError) warnings.push({ ...keyError, context })

    const value = KeybindingValueSchema().safeParse(rawAction)
    if (!value.success) {
      warnings.push(invalidActionWarning(key, rawAction, context))
    }

    const action = value.success ? value.data : parseLegacyCommand(rawAction)
    // Chat handlers also resolve Global and active contexts, so this is advisory.
    if (action?.startsWith('command:') && context && context !== 'Chat') {
      warnings.push({
        type: 'invalid_action',
        severity: 'warning',
        message: `Command binding "${action}" must be in "Chat" context, not "${context}"`,
        key,
        context,
        action,
        suggestion: 'Move this binding to a block with "context": "Chat"',
      })
    }
    if (keyError || !context) continue
    // Keep the key even when the action is invalid. Dropping the override
    // could restore a default such as Enter accepting a permission request.
    bindings[key] = action === undefined
      ? { invalidAction: typeof rawAction === 'string' ? rawAction : undefined }
      : action

    if (action === 'voice:pushToTalk') {
      // Hold detection needs OS auto-repeat. Bare letters print into the
      // input during warmup and the activation strip is best-effort.
      const ks = parseChord(key)[0]
      if (
        ks &&
        !ks.ctrl &&
        !ks.alt &&
        !ks.shift &&
        !ks.meta &&
        !ks.super &&
        /^[a-z]$/.test(ks.key)
      ) {
        warnings.push({
          type: 'invalid_action',
          severity: 'warning',
          message: `Binding "${key}" to voice:pushToTalk prints into the input during warmup; use space or a modifier combo like meta+k`,
          key,
          context,
          action,
        })
      }
    }
  }

  if (context) return { context, bindings }
}

/**
 * Detect duplicate keys within the same bindings block in a JSON string.
 * JSON.parse silently uses the last value for duplicate keys,
 * so we need to check the raw string to warn users.
 *
 * Only warns about duplicates within the same context's bindings object.
 * Duplicates across different contexts are allowed (e.g., "enter" in Chat
 * and "enter" in Confirmation).
 */
export function checkDuplicateKeysInJson(
  jsonString: string,
): KeybindingWarning[] {
  const warnings: KeybindingWarning[] = []

  // Find each "bindings" block and check for duplicates within it
  // Pattern: "bindings" : { ... }
  const bindingsBlockPattern =
    /"bindings"\s*:\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g

  let blockMatch
  while ((blockMatch = bindingsBlockPattern.exec(jsonString)) !== null) {
    const blockContent = blockMatch[1]
    if (!blockContent) continue

    // Find the context for this block by looking backwards
    const textBeforeBlock = jsonString.slice(0, blockMatch.index)
    const contextMatch = textBeforeBlock.match(
      /"context"\s*:\s*"([^"]+)"[^{]*$/,
    )
    const context = contextMatch?.[1] ?? 'unknown'

    // Find all keys within this bindings block
    const keyPattern = /"([^"]+)"\s*:/g
    const keysByName = new Map<string, number>()

    let keyMatch
    while ((keyMatch = keyPattern.exec(blockContent)) !== null) {
      const key = keyMatch[1]
      if (!key) continue

      const count = (keysByName.get(key) ?? 0) + 1
      keysByName.set(key, count)

      if (count === 2) {
        // Only warn on the second occurrence
        warnings.push({
          type: 'duplicate',
          severity: 'warning',
          message: `Duplicate key "${key}" in ${context} bindings`,
          key,
          context,
          suggestion: `This key appears multiple times in the same context. JSON uses the last value, earlier values are ignored.`,
        })
      }
    }
  }

  return warnings
}

function readUserBlocks(userBlocks: unknown) {
  const blocks: ValidatedKeybindingBlock[] = []
  const warnings: KeybindingWarning[] = []
  if (!Array.isArray(userBlocks)) {
    warnings.push({
      type: 'parse_error',
      severity: 'error',
      message: 'keybindings.json must contain an array',
      suggestion: 'Wrap your bindings in [ ]',
    })
    return { blocks, warnings }
  }

  for (const [index, raw] of userBlocks.entries()) {
    const block = validateBlock(raw, index, warnings)
    if (block) blocks.push(block)
  }

  return { blocks, warnings }
}

export function validateUserConfig(userBlocks: unknown): KeybindingWarning[] {
  return readUserBlocks(userBlocks).warnings
}

/**
 * Check for duplicate bindings within the same context.
 * Only checks user bindings (not default + user merged).
 */
export function checkDuplicates(
  blocks: ValidatedKeybindingBlock[],
): KeybindingWarning[] {
  const warnings: KeybindingWarning[] = []
  const seenByContext = new Map<KeybindingContextName, Map<string, string | null>>()

  for (const block of blocks) {
    const contextMap =
      seenByContext.get(block.context) ?? new Map<string, string | null>()
    seenByContext.set(block.context, contextMap)

    for (const [key, value] of Object.entries(block.bindings)) {
      const action = isInvalidAction(value)
        ? value.invalidAction ?? 'invalid action'
        : value
      const normalizedKey = normalizeKeyForComparison(key)
      const existingAction = contextMap.get(normalizedKey)

      if (existingAction !== undefined && existingAction !== action) {
        warnings.push({
          type: 'duplicate',
          severity: 'warning',
          message: `Duplicate binding "${key}" in ${block.context} context`,
          key,
          context: block.context,
          action: action ?? 'null (unbind)',
          suggestion: `Previously bound to "${existingAction}". Only the last binding will be used.`,
        })
      }

      contextMap.set(normalizedKey, action)
    }
  }

  return warnings
}

/**
 * Check for reserved shortcuts that may not work.
 */
export function checkReservedShortcuts(
  bindings: ParsedBinding[],
): KeybindingWarning[] {
  const warnings: KeybindingWarning[] = []
  const reserved = getReservedShortcuts()

  for (const binding of bindings) {
    const keyDisplay = chordToString(binding.chord)
    const normalizedKey = chordToComparisonKey(binding.chord)

    // Check against reserved shortcuts
    for (const res of reserved) {
      if (normalizeKeyForComparison(res.key) === normalizedKey) {
        warnings.push({
          type: 'reserved',
          severity: res.severity,
          message: `"${keyDisplay}" may not work: ${res.reason}`,
          key: keyDisplay,
          context: binding.context,
          action: binding.action ?? undefined,
        })
      }
    }
  }

  return warnings
}

/** Check user overrides before merging them with the defaults. */
export function parseAndValidateBindings(userBlocks: unknown) {
  const { blocks, warnings } = readUserBlocks(userBlocks)
  const bindings = parseBindings(blocks)
  warnings.push(...checkDuplicates(blocks), ...checkReservedShortcuts(bindings))

  const seen = new Set<string>()
  const uniqueWarnings = warnings.filter(w => {
    const key = `${w.type}:${w.key}:${w.context}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { bindings, warnings: uniqueWarnings }
}

export function validateBindings(
  userBlocks: unknown,
  _parsedBindings: ParsedBinding[],
): KeybindingWarning[] {
  return parseAndValidateBindings(userBlocks).warnings
}

/**
 * Format a warning for display to the user.
 */
export function formatWarning(warning: KeybindingWarning): string {
  const icon = warning.severity === 'error' ? '✗' : '⚠'
  let msg = `${icon} Keybinding ${warning.severity}: ${warning.message}`

  if (warning.suggestion) {
    msg += `\n  ${warning.suggestion}`
  }

  return msg
}

/**
 * Format multiple warnings for display.
 */
export function formatWarnings(warnings: KeybindingWarning[]): string {
  if (warnings.length === 0) return ''

  const errors = warnings.filter(w => w.severity === 'error')
  const warns = warnings.filter(w => w.severity === 'warning')

  const lines: string[] = []

  if (errors.length > 0) {
    lines.push(
      `Found ${errors.length} keybinding ${plural(errors.length, 'error')}:`,
    )
    for (const e of errors) {
      lines.push(formatWarning(e))
    }
  }

  if (warns.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push(
      `Found ${warns.length} keybinding ${plural(warns.length, 'warning')}:`,
    )
    for (const w of warns) {
      lines.push(formatWarning(w))
    }
  }

  return lines.join('\n')
}
