import { attachmentName, isInlineImagePath } from '../../../src/shared/attachmentReferences'
import { matchPromptCommand } from '../../../src/shared/promptCommand'
import { parseUserMessageSegments } from '../../../src/shared/userMessageCapabilities'
import { validSessionTarget } from './composerReferences'
import type { ChatItem, HistoryEntry, ServerEvent } from './types'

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
const commandEnvelope = /^\s*(?:<command-message>([^<>]*)<\/command-message>\s*)?<command-name>([^<>]+)<\/command-name>\s*(?:<command-message>([^<>]*)<\/command-message>\s*)?(?:<command-args>([\s\S]*?)<\/command-args>\s*)?$/

export function readCommandHistory(texts: string[]): ChatItem['commandHistory'] {
  const commands: string[] = []
  const sessionReferences: { sessionId: string }[] = []
  for (const text of texts) {
    if (!text.trim()) continue
    const match = commandEnvelope.exec(text)
    if (!match) return
    const name = match[2].trim()
    const [command] = parseUserMessageSegments(name)
    if (command?.type !== 'command' || command.name !== name) return
    const args = match[4] ?? ''
    const parsed = splitReferences(args)
    if (parsed) sessionReferences.push(...parsed.sessionReferences)
    const body = decodeArgument(parsed?.content ?? args)
    commands.push(body ? `${name} ${body}` : name)
  }
  if (commands.length) return { displayText: commands.join('\n'), sessionReferences }
}

type Attachments = NonNullable<ChatItem['attachments']>
type CommandMetadata = Pick<HistoryEntry, 'selectedCommand' | 'commandMaterials'>

function onlyFields(value: unknown, fields: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key))
}

// Both history and replay project only the original human prompt.
function ownsCommandMaterials(source: Record<string, unknown>) {
  const origin = source.origin
  return !source.guideId && !source.scheduledTask && !source.collaboration &&
    !source.isMeta && !source.isVirtual && !source.isSynthetic && !source.isSidechain && !source.bodyTruncated &&
    !source.parentToolUseId && !source.parent_tool_use_id && source.toolUseResult === undefined && !source.tool_use_result &&
    (origin === undefined || (!!origin && typeof origin === 'object' && 'kind' in origin && origin.kind === 'human'))
}

function readSelection(entry: CommandMetadata, texts: string[], displayText: string) {
  const { commandMaterials = {}, selectedCommand } = entry
  if (!selectedCommand || !commandMaterials) return
  const commands = texts.filter(text => text.trim())
  if (commands.length !== 1) return
  const { context = '', attachments } = commandMaterials
  if (typeof context !== 'string' || (selectedCommand.contextLength ?? 0) !== context.length ||
      !matchPromptCommand(context + displayText, selectedCommand)) return
  // Even if labels must be withheld, a matching material-bearing prompt cannot be edited as text.
  const hasMaterials = !!context || !!attachments?.length
  if (!onlyFields(selectedCommand, ['kind', 'name', 'contextLength']) ||
      !onlyFields(commandMaterials, ['context', 'attachments']) ||
      (attachments !== undefined && !Array.isArray(attachments))) return { hasMaterials }
  // Only the original single command can own a selection. Other layouts remain displayable.
  const header = commandEnvelope.exec(commands[0])
  if (!header) return { hasMaterials }
  const [, message, name, trailingMessage, args] = header
  if (name !== name.trim() || (message !== undefined && '/' + message !== name) ||
      trailingMessage !== undefined || args?.includes('</command-args>') ||
      (selectedCommand.kind === 'agent') !== (name === '/agent')) return { hasMaterials }
  return { hasMaterials, materials: commandMaterials }
}

function commandAttachments(materials: HistoryEntry['commandMaterials'], images: Attachments) {
  if (!Array.isArray(materials?.attachments)) return images
  const attachments: Attachments = []
  let imageIndex = 0
  for (const value of materials.attachments) {
    if (!value || (value.type !== 'file' && value.type !== 'image')) continue
    const { type, path, name, mimeType, isDirectory } = value
    if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path) || /^(?:data:|\w+:\/\/)/i.test(path) ||
        (name !== undefined && typeof name !== 'string') || (mimeType !== undefined && typeof mimeType !== 'string') ||
        (isDirectory !== undefined && typeof isDirectory !== 'boolean')) continue
    // Path-only uploads are labels. Only an existing transcript image block can supply preview bytes.
    if (type === 'image') {
      const normalized = path.replaceAll('\\', '/')
      if (isDirectory !== undefined || !isInlineImagePath(normalized) || !/^(?:[a-z]:)?\//i.test(normalized) ||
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

/** WS carries labels only. Never accept inline data, a partial material list or an editable draft. */
export function replayCommandFields(event: Extract<ServerEvent, { type: 'user_message_replay' }>) {
  const prompt = event.promptCommand
  if (!prompt || !ownsCommandMaterials(event) ||
      (event.sessionReferences !== undefined && !Array.isArray(event.sessionReferences)) ||
      !onlyFields(prompt, ['xml', 'selectedCommand', 'commandMaterials']) ||
      typeof prompt.xml !== 'string' || prompt.xml.trim() !== prompt.xml) return
  const texts = [prompt.xml]
  const commandHistory = readCommandHistory(texts)
  if (!commandHistory || commandHistory.displayText !== event.content) return
  const materials = readSelection(prompt, texts, event.content)?.materials
  if (!materials || materials.attachments?.some(value =>
    !onlyFields(value, ['type', 'path', 'name', 'mimeType', 'isDirectory']))) return
  const attachments = commandAttachments(materials, [])
  if (attachments.length !== (materials.attachments?.length ?? 0)) return
  return { commandHistory, attachments, context: materials.context }
}

/** Keep local bytes and existing paths. An upload receipt may fill a missing path only. */
export function commandReplayAttachments(local: ChatItem['attachments'], staged: Attachments) {
  if (!local?.length) return staged
  if (local.length !== staged.length) return local
  return local.map((attachment, index) => {
    const label = staged[index]
    if (!attachment.data || attachment.path || attachment.isDirectory || label.isDirectory ||
        attachment.type !== label.type || attachment.name !== label.name || attachment.mimeType !== label.mimeType)
      return attachment
    return { ...attachment, path: label.path }
  })
}

export function commandHistoryFields(entry: HistoryEntry, texts: string[], images: Attachments = []) {
  const commandHistory = readCommandHistory(texts)
  if (!commandHistory) return
  const text = commandHistory.displayText
  const selection = readSelection(entry, texts, text)
  const materials = entry.type === 'user' && ownsCommandMaterials(entry) ? selection?.materials : undefined
  const attachments = commandAttachments(materials, images)
  return {
    commandHistory, text,
    ...(attachments.length ? { attachments } : {}),
    ...(!attachments.length && !selection?.hasMaterials && { editableText: texts.join('\n') }),
  }
}
