import type { createBaseHookInput } from '../utils/hooks.js'

/** JSON sent to the configured file suggestion command for an @ mention. */
export type FileSuggestionCommandInput = ReturnType<typeof createBaseHookInput> & {
  query: string
}
