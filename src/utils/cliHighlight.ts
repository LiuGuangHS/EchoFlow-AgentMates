import { extname } from 'path'
import { isEnvDefinedFalsy } from './envUtils.js'

export type CliHighlight = typeof import('../native-ts/color-diff/index.js').cliHighlight

// React.use needs a stable promise across renders. The renderer itself loads
// the language grammars lazily on the first actual code block or lookup.
const disabled = Promise.resolve(null)
let renderer: Promise<CliHighlight | null> | undefined

export function getCliHighlightPromise(): Promise<CliHighlight | null> {
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT)) return disabled
  renderer ??= import('../native-ts/color-diff/index.js')
    .then(module => module.cliHighlight)
    .catch(() => null)
  return renderer
}

export async function getLanguageName(filePath: string): Promise<string> {
  const ext = extname(filePath).slice(1)
  if (!ext) return 'unknown'
  const highlight = await getCliHighlightPromise()
  return highlight?.getLanguageName(ext) ?? 'unknown'
}
