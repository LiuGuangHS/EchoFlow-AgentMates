/** Independent choices. Ultracode overrides effort for execution only. */
export type RuntimeModes = {
  openAIFastMode?: boolean
  claudeFastMode?: boolean
  ultracode?: boolean
}

export type RuntimeConfig = RuntimeModes & {
  providerId: string | null
  modelId: string
  effortLevel?: string
}

export type RuntimeApproval = {
  runId: string
  requestId: string
  toolUseId?: string
  kind: 'tool' | 'user-input'
  allow: boolean
  deny: boolean
  alwaysLabel?: string
}

/** Project the available choices. Only a matching permission_request opens a decision. */
export function runtimeApproval(frame: {
  runId: string
  turnId: string
  requestId?: string
  toolUseId?: string
  approval?: { kind: string; options: readonly { id: string; effect: string; label: string }[] }
}): RuntimeApproval | undefined {
  const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
  if (!nonempty(frame.runId) || !nonempty(frame.turnId) || !nonempty(frame.requestId)) return
  const { approval } = frame
  if (approval?.kind !== 'tool' && approval?.kind !== 'user-input') return
  const options: typeof approval.options = Array.isArray(approval.options) ? approval.options : []
  // The server selects by effect, then the engine selects by ID. Both must be unique.
  function unique(effect: string) {
    const matches = options.filter(option => option?.effect === effect)
    const match = matches[0]
    if (!match || matches.length !== 1 || !nonempty(match.id)) return
    if (options.filter(option => option?.id === match.id).length === 1) return match
  }
  const always = approval.kind === 'tool' && unique('allow-always')?.label
  return {
    runId: frame.runId,
    requestId: 'runtime:' + frame.turnId + ':' + frame.requestId,
    ...(nonempty(frame.toolUseId) && { toolUseId: frame.toolUseId }),
    kind: approval.kind,
    allow: !!unique('allow-once'),
    deny: !!unique('deny'),
    ...(nonempty(always) && { alwaysLabel: always.trim() }),
  }
}

export type ReportedServiceTier = 'fast' | 'priority' | 'standard' | 'default' | 'flex' | 'scale'
export type FastModeStatus = ReportedServiceTier | 'cooldown' | 'unconfirmed' | 'unavailable'

export function reportedServiceTier(value: unknown): ReportedServiceTier | undefined {
  switch (value) {
    case 'fast':
    case 'priority':
    case 'standard':
    case 'default':
    case 'flex':
    case 'scale':
      return value
  }
}

export function readRuntimeModes(value: RuntimeModes | Record<string, unknown>): RuntimeModes {
  return {
    ...(typeof value.openAIFastMode === 'boolean' ? { openAIFastMode: value.openAIFastMode } : {}),
    ...(typeof value.claudeFastMode === 'boolean' ? { claudeFastMode: value.claudeFastMode } : {}),
    ...(typeof value.ultracode === 'boolean' ? { ultracode: value.ultracode } : {}),
  }
}

export function sameRuntimeModes(a: RuntimeModes | null | undefined, b: RuntimeModes): boolean {
  return (a?.openAIFastMode ?? false) === (b.openAIFastMode ?? false) &&
    (a?.claudeFastMode ?? false) === (b.claudeFastMode ?? false) &&
    (a?.ultracode ?? false) === (b.ultracode ?? false)
}

export function supportsClaudeFast(model: string): boolean {
  return /(?:^|[./])(?:claude-)?opus-4-[68](?=$|[-:@\[])/i.test(model)
}

export function supportsClaudeXHigh(model: string): boolean {
  return /(?:^|[./])(?:claude-)?(?:opus-4-[78]|(?:opus|sonnet|haiku|fable|mythos)-5)(?=$|[-:@\[])/i.test(model)
}
