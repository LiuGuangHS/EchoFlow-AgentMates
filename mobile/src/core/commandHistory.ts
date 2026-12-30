import { attachmentName } from '../../../src/shared/attachmentReferences'
import { matchPromptCommand } from '../../../src/shared/promptCommand'
import { parseUserMessageSegments } from '../../../src/shared/userMessageCapabilities'
import { validSessionTarget } from './composerReferences'
import type { ChatItem, HistoryEntry } from './types'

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

type Attachments = NonNullable<ChatItem['attachments']>

function selectedMaterials(entry: HistoryEntry, texts: string[], displayText: string) {
  const { commandMaterials, selectedCommand } = entry
  if (!commandMaterials || !selectedCommand || texts.filter(text => text.trim()).length !== 1) return
  // The native bubble has no selection renderer. Use the exact prefix only to verify
  // the command boundary, never as display text or an editable draft.
  const { context = '' } = commandMaterials
  if (typeof context !== 'string' || (selectedCommand.contextLength ?? 0) !== context.length) return
  if (matchPromptCommand(context + displayText, selectedCommand)) return commandMaterials
}

function commandAttachments(materials: HistoryEntry['commandMaterials'], images: Attachments) {
  if (!Array.isArray(materials?.attachments)) return images
  const attachments: Attachments = []
  let imageIndex = 0
  for (const value of materials.attachments) {
    if (!value || (value.type !== 'file' && value.type !== 'image')) continue
    const { type, path, name, mimeType, isDirectory } = value
    if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path) || /^(?:data:|\w+:\/\/)/i.test(path)) continue
    // Path-only uploads are labels. Only an existing transcript image block can supply preview bytes.
    if (type === 'image') {
      const normalized = path.replaceAll('\\', '/')
      if (isDirectory || !/^(?:[a-z]:)?\//i.test(normalized) ||
          !/\/uploads\/[^/]+\/[^/]+$/.test(normalized) || /\/\.{1,2}(?:\/|$)/.test(normalized)) continue
    }
    const inline = type === 'image' ? images[imageIndex] : undefined
    const sameImage = inline && (!inline.path || inline.path === path)
    if (sameImage) imageIndex++
    attachments.push({
      type, path,
      name: typeof name === 'string' && name.trim() ? name : attachmentName(path),
      ...(type === 'file' && isDirectory === true && { isDirectory: true }),
      ...(typeof mimeType === 'string' && mimeType && { mimeType }),
      ...(sameImage && inline),
    })
  }
  return attachments.concat(images.slice(imageIndex))
}

export function commandHistoryFields(entry: HistoryEntry, texts: string[], images: Attachments = []) {
  const commandHistory = readCommandHistory(texts)
  if (!commandHistory) return
  const text = commandHistory.displayText
  const materials = selectedMaterials(entry, texts, text)
  const attachments = commandAttachments(materials, images)
  return {
    commandHistory, text,
    ...(attachments.length ? { attachments } : {}),
    ...(!attachments.length && !materials?.context && { editableText: texts.join('\n') }),
  }
}
