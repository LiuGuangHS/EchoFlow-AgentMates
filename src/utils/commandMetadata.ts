import {
  COMMAND_ARGS_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_NAME_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
} from '../constants/xml.js'
import { isInlineImagePath } from '../shared/attachmentReferences.js'
import { matchPromptCommand, type PromptCommandMaterials } from '../shared/promptCommand.js'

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

export function splitSessionReferenceContext(text: string): { content: string; sessionReferences?: { sessionId: string }[] } {
  const match = /\n\n<session_references>\n[^\n]*\n(\[[^\n]*\])\n<\/session_references>$/.exec(text)
  if (!match) return { content: text }
  try {
    const references: unknown = JSON.parse(match[1]!)
    if (!Array.isArray(references) || references.length > 20 || references.some(item =>
      !item || typeof item.sessionId !== 'string' || !item.sessionId || item.sessionId.length > 200)) return { content: text }
    return { content: text.slice(0, match.index), sessionReferences: references.map(item => ({ sessionId: item.sessionId })) }
  } catch { return { content: text } }
}

type SplitReferences = (args: string) => { content: string; sessionReferences?: { sessionId: string }[] }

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

function isCommandAttachment(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.keys(value).some(key => !['type', 'path', 'name', 'mimeType', 'isDirectory'].includes(key))) return false
  if ('name' in value && typeof value.name !== 'string') return false
  if ('mimeType' in value && typeof value.mimeType !== 'string') return false
  if (!('path' in value) || typeof value.path !== 'string' || !value.path.trim() ||
      /[\0\r\n]|^(?:data:|\w+:\/\/)/i.test(value.path) || !('type' in value)) return false
  if (value.type === 'file') return !('isDirectory' in value) || typeof value.isDirectory === 'boolean'
  // Inline images have already been copied into the session's upload directory.
  const path = value.path.replaceAll('\\', '/')
  return value.type === 'image' && !('isDirectory' in value) && isInlineImagePath(path) &&
    /^(?:[a-z]:)?\//i.test(path) && /\/uploads\/[^/]+\/[^/]+$/.test(path) && !/\/\.{1,2}\//.test(path)
}

function isCommandMaterials(value: unknown): value is PromptCommandMaterials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.keys(value).some(key => key !== 'context' && key !== 'attachments')) return false
  if ('context' in value && typeof value.context !== 'string') return false
  return !('attachments' in value) ||
    (Array.isArray(value.attachments) && value.attachments.every(isCommandAttachment))
}

/** The original user XML owns its selection. Never consult a neighboring model prompt. */
export function readStoredPromptCommand(
  content: unknown,
  { selectedCommand, commandMaterials: rawMaterials }: { selectedCommand?: unknown; commandMaterials?: unknown },
) {
  if (!selectedCommand) return
  const commandMaterials = isCommandMaterials(rawMaterials) ? rawMaterials : undefined
  if (rawMaterials !== undefined && !commandMaterials) return
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
    ? content[0].text : content
  if (typeof text !== 'string') return
  const header = /^(?:<command-message>([^<]+)<\/command-message>\s*)?<command-name>\/([^<]+)<\/command-name>(?:\s*<command-args>[\s\S]*?<\/command-args>)?$/.exec(text)
  if (!header || (header[1] && header[1] !== header[2]) || text.indexOf('</command-args>') !== text.lastIndexOf('</command-args>')) return
  const command = getCommandMetadata(text, splitSessionReferenceContext)
  if (!command) return
  const context = commandMaterials?.context ?? ''
  const selection = matchPromptCommand(context + command.displayText, selectedCommand)
  if (!selection || (selection.contextLength ?? 0) !== context.length) return
  if ((selection.kind === 'agent') !== (header[2] === 'agent')) return
  return { selectedCommand: selection, ...(commandMaterials && { commandMaterials }) }
}

export function shouldHideCommandMetadataContent(content: unknown, splitReferences?: SplitReferences): boolean {
  const textBlocks = extractTextBlocks(content)
  if (textBlocks.length === 0) return false
  if (!textBlocks.some(hasCommandMetadataTag)) return false
  return getCommandMetadata(content, splitReferences) === null
}
