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
  if (contextLength && !isComposerContext(content.slice(0, contextLength))) return
  const head = kind === 'agent' ? '/agent ' + name : '/' + name
  const end = contextLength + head.length
  if (!content.startsWith(head, contextLength) || (end < content.length && content[end] !== ' ')) return
  return contextLength ? { kind, name, contextLength } : { kind, name }
}

// Validate only the exact prefix declared by the composer. In particular a
// blank line and slash inside a quote must not be mistaken for its end.
function isComposerContext(prefix: string): boolean {
  if (!prefix.endsWith('\n\n')) return false
  const lines = prefix.slice(0, -2).split('\n')
  let index = 0
  function consumeQuote(chat: boolean) {
    const opening = lines[index++] ?? ''
    const fence = /^(`{3,})[^`\r]*$/.exec(opening)?.[1]
    if (!fence || (chat && opening !== fence)) return false
    let hasContent = false
    while (index < lines.length && lines[index] !== fence) {
      const line = lines[index++]!
      // The composer always uses a longer fence than any run inside the quote.
      if (line.includes(fence)) return false
      if (line.trim()) hasContent = true
    }
    if (!hasContent || index === lines.length) return false
    index++
    return true
  }

  const location = /^@"[^"\r\n]+":$/
  const chatHeader = 'Referenced chat context:'
  if (lines[index] === 'Referenced workspace context:') {
    index++
    if (!location.test(lines[index] ?? '')) return false
    while (location.test(lines[index] ?? '')) {
      index++
      if (lines[index]?.startsWith('Comment: ')) {
        if (!lines[index]!.slice('Comment: '.length).trim()) return false
        index++
        while (index < lines.length && !location.test(lines[index]!) &&
            lines[index] !== chatHeader && !lines[index]!.startsWith('```')) {
          if (!lines[index++]!.trim()) return false
        }
      }
      if (lines[index]?.startsWith('```') && !consumeQuote(false)) return false
    }
    if (index === lines.length) return true
  }
  if (lines[index++] !== chatHeader || index === lines.length) return false
  while (index < lines.length) {
    const role = lines[index++]
    if ((role !== 'User message:' && role !== 'Assistant message:') || !consumeQuote(true)) return false
  }
  return true
}
