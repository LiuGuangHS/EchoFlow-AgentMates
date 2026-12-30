import {
  COMMAND_ARGS_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
} from '../constants/xml.js'

const COMMAND_METADATA_TAGS = new Set([
  COMMAND_NAME_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_ARGS_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  'skill-format',
])

const XML_TAG_BLOCK_PATTERN = /<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/gi

function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function rawXmlTag(xml: string, tag: string, plainTagsOnly: boolean): string {
  const attributes = plainTagsOnly ? '' : '(?:\\s[^>]*)?'
  return xml.match(new RegExp(`<${tag}${attributes}>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1] ?? ''
}

function extractTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []

  // Rewind compares every text block, including blanks and internal whitespace.
  return content.flatMap((block) => {
    if (!block || typeof block !== 'object') return []
    const record = block as Record<string, unknown>
    return record.type === 'text' && typeof record.text === 'string'
      ? [record.text]
      : []
  })
}

function hasCommandMetadataTag(text: string): boolean {
  return (
    text.includes(`<${COMMAND_NAME_TAG}>`) ||
    text.includes(`<${COMMAND_MESSAGE_TAG}>`) ||
    text.includes(`<${COMMAND_ARGS_TAG}>`) ||
    text.includes(`<${LOCAL_COMMAND_CAVEAT_TAG}>`) ||
    text.includes('<skill-format>')
  )
}

function isOnlyKnownCommandMetadata(text: string): boolean {
  const remainder = text.replace(XML_TAG_BLOCK_PATTERN, (match, tag: string) => (
    COMMAND_METADATA_TAGS.has(tag.toLowerCase()) ? '' : match
  ))
  return remainder.trim().length === 0
}

type SplitReferences = (args: string) => { content: string; sessionReferences: { sessionId: string }[] }

function parseCommandMetadataText(text: string, splitReferences?: SplitReferences) {
  const trimmed = text.trim()
  if (!hasCommandMetadataTag(trimmed)) return null
  if (!isOnlyKnownCommandMetadata(trimmed)) return null

  // Retain the desktop reader's plain-tag boundary for editable metadata.
  const read = (tag: string) => rawXmlTag(trimmed, tag, !!splitReferences)
  const commandName = decodeXmlText(read(COMMAND_NAME_TAG).trim())
  if (!commandName) return null

  if (read('skill-format').trim() === 'true') {
    const skill = decodeXmlText(read(COMMAND_MESSAGE_TAG).trim()) || commandName.replace(/^\//, '')
    return { displayText: `Skill(${skill})`, sessionReferences: [] }
  }
  const name = commandName.startsWith('/') ? commandName : `/${commandName}`
  // Split before decoding so a quoted XML example cannot become a selection.
  const rawArgs = read(COMMAND_ARGS_TAG)
  const parsed = splitReferences?.(rawArgs)
  const args = decodeXmlText((parsed?.content ?? rawArgs).trim())
  return {
    displayText: [name, args].filter(Boolean).join(' '),
    sessionReferences: parsed?.sessionReferences ?? [],
  }
}

/** History can split the argument envelope for editing. WS replay splits it after formatting. */
export function getCommandMetadata(content: unknown, splitReferences?: SplitReferences) {
  const textBlocks = extractTextBlocks(content)
  const displayBlocks: string[] = []
  const sessionReferences: { sessionId: string }[] = []
  for (const text of textBlocks) {
    if (!text.trim()) continue
    const command = parseCommandMetadataText(text, splitReferences)
    if (!command) return null
    sessionReferences.push(...command.sessionReferences)
    displayBlocks.push(command.displayText)
  }
  if (!displayBlocks.length) return null
  return { rawText: textBlocks.join('\n'), displayText: displayBlocks.join('\n'), sessionReferences }
}

export function getCommandMetadataDisplayText(content: unknown): string | null {
  return getCommandMetadata(content)?.displayText ?? null
}

export function shouldHideCommandMetadataContent(content: unknown, splitReferences?: SplitReferences): boolean {
  const textBlocks = extractTextBlocks(content)
  if (textBlocks.length === 0) return false
  if (!textBlocks.some(hasCommandMetadataTag)) return false
  return getCommandMetadata(content, splitReferences) === null
}
