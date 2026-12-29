import { feature } from 'bun:bundle'

type ProactiveRuntime = {
  isProactiveActive(): boolean
  isProactivePaused(): boolean
  activateProactive(source: 'command'): void
  deactivateProactive(): void
  pauseProactive(): void
  resumeProactive(): void
  setContextBlocked(blocked: boolean): void
  subscribeToProactiveChanges(listener: () => void): () => void
  getNextTickAt(): number | null
}

// An enabled build flag can still resolve to a generated placeholder. Only
// expose an operational runtime to the prompt, CLI controls and REPL together.
function resolveRuntime(source: ProactiveRuntime | { __stubMissing: true }): ProactiveRuntime | null {
  if ('__stubMissing' in source) return null
  if (
    typeof source.isProactiveActive !== 'function' ||
    typeof source.isProactivePaused !== 'function' ||
    typeof source.activateProactive !== 'function' ||
    typeof source.deactivateProactive !== 'function' ||
    typeof source.pauseProactive !== 'function' ||
    typeof source.resumeProactive !== 'function' ||
    typeof source.setContextBlocked !== 'function' ||
    typeof source.subscribeToProactiveChanges !== 'function' ||
    typeof source.getNextTickAt !== 'function'
  ) return null
  return source
}

const source: typeof import('./index.js') | null =
  feature('PROACTIVE') || feature('KAIROS') ? require('./index.js') : null

export const proactiveModule = source && resolveRuntime(source)
export const PROACTIVE_UNAVAILABLE = 'Proactive mode is unavailable in this build.'
