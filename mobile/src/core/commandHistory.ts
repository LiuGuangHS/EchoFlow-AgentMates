import { parseUserMessageSegments } from '../../../src/shared/userMessageCapabilities'
import { validSessionTarget } from './composerReferences'
import type { ChatItem } from './types'

export function displayedSessionReferences(item: ChatItem) {
  return item.sessionReferences ?? item.commandHistory?.sessionReferences
}

// Split before decoding XML. An escaped example is part of the user's argument.
function splitReferences(args: string) {
  const match = /(?:^|\n\n)<session_references>\n[^\n]*\n(\[[^\n]*\])\n<\/session_references>\s*$/.exec(args)
  if (!match) return
  try {
    const values: unknown = JSON.parse(match[1])
    if (!Array.isArray(values) || !values.length || values.length > 20) return
    const ids = new Set<string>()
    for (const ref of values) {
      if (!validSessionTarget(ref?.sessionId) || ids.has(ref.sessionId)) return
      ids.add(ref.sessionId)
    }
    return { content: args.slice(0, match.index), sessionReferences: [...ids].map(sessionId => ({ sessionId })) }
  } catch {
    return
  }
}

function decodeArgument(text: string) {
  return text.trim().replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'").replaceAll('&amp;', '&')
}

// Metro only includes src/shared. Accept the two complete XML layouts emitted by
// formatCommandInputTags and formatSlashCommandLoadingMetadata, never an inline tag.
const commandEnvelope = /^\s*(?:<command-message>[^<>]*<\/command-message>\s*)?<command-name>([^<>]+)<\/command-name>\s*(?:<command-message>[^<>]*<\/command-message>\s*)?(?:<command-args>([\s\S]*?)<\/command-args>\s*)?$/

export function readCommandHistory(texts: string[]): ChatItem['commandHistory'] {
  const commands: string[] = []
  const sessionReferences: { sessionId: string }[] = []
  for (const text of texts) {
    if (!text.trim()) continue
    const match = commandEnvelope.exec(text)
    if (!match) return
    const name = match[1].trim()
    const [command] = parseUserMessageSegments(name)
    if (command?.type !== 'command' || command.name !== name) return
    const args = match[2] ?? ''
    const parsed = splitReferences(args)
    if (parsed) sessionReferences.push(...parsed.sessionReferences)
    const body = decodeArgument(parsed?.content ?? args)
    commands.push(body ? `${name} ${body}` : name)
  }
  if (commands.length) return { displayText: commands.join('\n'), sessionReferences }
}
