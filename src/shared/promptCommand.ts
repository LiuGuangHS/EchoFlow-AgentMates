/** Identifies a single Agent or workflow pick in an otherwise unchanged composer frame. */
export type PromptCommandSelection = {
  kind: 'agent' | 'workflow'
  name: string
  /** UTF-16 length of the formatted context, including the two separating newlines. */
  contextLength?: number
}

/** User-supplied context and attachment references kept beside the original command XML. */
export type PromptCommandMaterials = {
  context?: string
  attachments?: {
    type: 'file' | 'image'
    path: string
    isDirectory?: boolean
    name?: string
    mimeType?: string
  }[]
}

/** Only retain a supplied selection while its exact command is still at the original boundary. */
export function matchPromptCommand(content: string, selection: unknown): PromptCommandSelection | undefined {
  if (!selection || typeof selection !== 'object' || !('kind' in selection) || !('name' in selection)) return
  const { kind, name } = selection
  if ((kind !== 'agent' && kind !== 'workflow') || typeof name !== 'string' || !name || /[\s/\0]/.test(name)) return
  const contextLength = 'contextLength' in selection ? selection.contextLength : 0
  if (typeof contextLength !== 'number' || !Number.isSafeInteger(contextLength) || contextLength < 0) return
  if (contextLength && !parsePromptCommandContext(content.slice(0, contextLength))) return
  const head = kind === 'agent' ? '/agent ' + name : '/' + name
  const end = contextLength + head.length
  if (!content.startsWith(head, contextLength) || (end < content.length && content[end] !== ' ')) return
  return contextLength ? { kind, name, contextLength } : { kind, name }
}

type CommandReference =
  | { location: string; note?: string; quote?: string }
  | { sourceRole: 'assistant' | 'user'; quote: string }

// Read only the prefix identified by the composer. A quoted slash command
// or blank line belongs to its fence, even when a second selection follows.
export function parsePromptCommandContext(prefix: string): CommandReference[] | undefined {
  if (!prefix.endsWith('\n\n')) return
  const lines = prefix.slice(0, -2).split('\n')
  const references: CommandReference[] = []
  let index = 0
  function consumeQuote(chat: boolean) {
    const opening = lines[index++] ?? ''
    const fence = /^(`{3,})[^`\r]*$/.exec(opening)?.[1]
    if (!fence || (chat && opening !== fence)) return
    const start = index
    while (index < lines.length && lines[index] !== fence) {
      const line = lines[index++]!
      // The composer always uses a longer fence than any run inside the quote.
      if (line.includes(fence)) return
    }
    if (index === lines.length) return
    const quote = lines.slice(start, index).join('\n')
    index++
    return quote.trim() ? quote : undefined
  }

  const location = /^@"[^"\r\n]+":$/
  const chatHeader = 'Referenced chat context:'
  if (lines[index] === 'Referenced workspace context:') {
    index++
    if (!location.test(lines[index] ?? '')) return
    while (location.test(lines[index] ?? '')) {
      const path = lines[index++]!.slice(2, -2)
      let note: string | undefined
      if (lines[index]?.startsWith('Comment: ')) {
        if (!lines[index]!.slice('Comment: '.length).trim()) return
        const start = index
        index++
        while (index < lines.length && !location.test(lines[index]!) &&
            lines[index] !== chatHeader && !lines[index]!.startsWith('```')) {
          if (!lines[index++]!.trim()) return
        }
        note = lines.slice(start, index).join('\n').slice('Comment: '.length)
      }
      let quote: string | undefined
      if (lines[index]?.startsWith('```')) {
        quote = consumeQuote(false)
        if (!quote) return
      }
      references.push({ location: path, note, quote })
    }
    if (index === lines.length) return references
  }
  if (lines[index++] !== chatHeader || index === lines.length) return
  while (index < lines.length) {
    const role = lines[index++]
    if (role !== 'User message:' && role !== 'Assistant message:') return
    const quote = consumeQuote(true)
    if (!quote) return
    references.push({ sourceRole: role === 'Assistant message:' ? 'assistant' : 'user', quote })
  }
  return references
}
