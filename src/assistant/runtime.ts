import { createInterface } from 'node:readline'
import { ndjsonSafeStringify } from '../cli/ndjsonSafeStringify.js'
import type { SDKControlResponse } from '../entrypoints/sdk/controlTypes.js'
import type { AppState } from '../state/AppStateStore.js'
import { getGlobalConfig } from '../utils/config.js'
import { safeParseJSONWithoutCache } from '../utils/json.js'
import { writeToStdout } from '../utils/process.js'

type Missing = { __stubMissing: true }

export type AssistantMode = {
  isAssistantMode(): boolean
  markAssistantForced?(): void
  isAssistantForced(): boolean
  initializeAssistantTeam(): Promise<AppState['teamContext']>
  getAssistantSystemPromptAddendum(): string
  getAssistantActivationPath?(): string | undefined
}

export const ASSISTANT_UNAVAILABLE = 'Assistant mode is unavailable in this build.'

// A generated module can expose callable proxies. Check its marker before
// looking at individual methods. Only an explicit daemon needs the force latch.
function resolveMode(source: AssistantMode | Missing) {
  if ('__stubMissing' in source) return null
  if (
    typeof source.isAssistantMode !== 'function' ||
    typeof source.isAssistantForced !== 'function' ||
    typeof source.initializeAssistantTeam !== 'function' ||
    typeof source.getAssistantSystemPromptAddendum !== 'function'
  ) return null
  return source
}

export async function loadAssistantMode() {
  const source = await import('./index.js').catch(() => null)
  return source && resolveMode(source)
}

function resolveGate(source: { isKairosEnabled(): Promise<boolean> } | Missing) {
  if ('__stubMissing' in source || typeof source.isKairosEnabled !== 'function') return null
  return source
}

export async function checkAssistantEntitlement(mode: AssistantMode, explicit: boolean) {
  // Only the explicit SDK daemon may bring its own entitlement.
  if (explicit && mode.isAssistantForced() === true) return true
  const source = await import('./gate.js').catch(() => null)
  const gate = source && resolveGate(source)
  if (!gate) throw new Error(ASSISTANT_UNAVAILABLE)
  return (await gate.isKairosEnabled()) === true
}

export async function initializeAssistantTeam(mode: AssistantMode) {
  const team = await mode.initializeAssistantTeam()
  if (
    !team || typeof team.teamName !== 'string' || typeof team.teamFilePath !== 'string' ||
    typeof team.leadAgentId !== 'string' || !team.teammates ||
    typeof team.teammates !== 'object' || Array.isArray(team.teammates)
  ) {
    throw new Error('Invalid assistant team context.')
  }
  return team
}

// Activation path is optional analytics metadata. A broken reporter cannot
// invalidate an already authorized and initialized team.
export function readActivationPath(mode: AssistantMode) {
  try {
    if (typeof mode.getAssistantActivationPath !== 'function') return undefined
    const path = mode.getAssistantActivationPath()
    return typeof path === 'string' ? path : undefined
  } catch {
    return undefined
  }
}

// A denied daemon may still be asked for its current usage. Starting the
// ordinary runner even with filtered stdin would also accept turns from
// SessionStart hooks, resumed sessions and the task scheduler.
export async function answerAssistantUsageRequests(options: Record<string, unknown>): Promise<boolean> {
  if (
    !options.print || process.stdin.isTTY || options.sdkUrl || options.teleport ||
    options.continue || options.resume || options.fromPr || options.rewindFiles ||
    options.inputFormat !== 'stream-json' || options.outputFormat !== 'stream-json' ||
    !(options.verbose ?? getGlobalConfig().verbose)
  ) return false

  const { isStdinMessage, normalizeSDKInput } = await import('../entrypoints/sdk/controlTypes.js')
  const { getSessionUsageSnapshot } = await import('../cost-tracker.js')
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let answered = false
  try {
    for await (const line of lines) {
      if (!line) continue
      const frame = normalizeSDKInput(safeParseJSONWithoutCache(line, false))
      if (!isStdinMessage(frame)) return false
      if (frame.type === 'keep_alive') continue
      if (frame.type !== 'control_request' || frame.request.subtype !== 'get_session_usage') return false
      const reply: SDKControlResponse = {
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: getSessionUsageSnapshot() },
      }
      writeToStdout(ndjsonSafeStringify(reply) + '\n')
      answered = true
    }
    return answered
  } finally {
    // Early rejection can leave the SDK pipe open after iteration ends.
    lines.close()
  }
}
