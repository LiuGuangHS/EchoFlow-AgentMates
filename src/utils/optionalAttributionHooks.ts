import { logError } from './log.js'

type AttributionHooks = {
  registerAttributionHooks?(): void | Promise<void>
  sweepFileContentCache?(): void | Promise<void>
  clearAttributionCaches?(): void | Promise<void>
}

// Callers gate this import on COMMIT_ATTRIBUTION. Some builds provide only
// a generated placeholder or a subset of the lifecycle hooks.
export function runOptionalAttributionHook(name: keyof AttributionHooks): void {
  void import('./attributionHooks.js')
    .then((hooks: AttributionHooks | { __stubMissing: true }) => {
      if ('__stubMissing' in hooks || typeof hooks[name] !== 'function') return
      return hooks[name]()
    })
    .catch(logError)
}
