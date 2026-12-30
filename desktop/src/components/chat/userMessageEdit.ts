import { stripAgentTeamRequest, withAgentTeamRequest } from '@/lib/agentTeamRequest'
import { normalizeSessionReferences, splitSessionReferenceContext } from '@/lib/sessionReferences'
import { sessionSourceTitle } from '@/lib/sessionNavigation'
import { parseUserMessageSegments } from '@/lib/userMessageCapabilities'
import {
  findMentionRanges,
  getSessionReferences,
  insertMentionIntoText,
  mentionModelText,
  mentionToken,
  tokenOccurrences,
  type ComposerMention,
  type NewComposerMention,
} from '@/lib/composerMentions'
import { capabilityKey, useCapabilityCatalogStore } from '../../stores/capabilityCatalogStore'
import {
  extractLeadingFileReferences,
  extractRestoredUserDisplay,
  pathsReferToSameFile,
  stripGeneratedImageMetadataLines,
} from '../../stores/chatStore'
import {
  formatWorkspaceReferencePrompt,
  type WorkspaceChatReference,
} from '../../stores/workspaceChatContextStore'
import type { AttachmentRef, UIAttachment, UIMessage } from '../../types/chat'

type UserTextMessage = Extract<UIMessage, { type: 'user_text' }>

export type EditableAttachment = UIAttachment & {
  id: string
  /** False when neither inline data nor a path survived; it cannot be resent. */
  sendable: boolean
}

export type UserMessageEditDraft = {
  expertise?: UserTextMessage['expertise']
  text: string
  attachments: EditableAttachment[]
  sessionReferences: Array<{ sessionId: string }>
  /** The message was sent with the composer's Agent Team switch on. */
  agentTeam?: boolean
  /** Skill/plugin pills shown as `@label` in `text`, in the shape the composer keeps them. */
  mentions?: ComposerMention[]
}

export type UserMessageResendPayload = {
  content: string
  attachments: AttachmentRef[]
  options: {
    expertise?: UserTextMessage['expertise']
    sessionReferences?: Array<{ sessionId: string }>
    displayContent: string
    displayAttachments: AttachmentRef[]
  }
  droppedAttachmentCount: number
}

// Placeholders the send path writes when a prompt carries attachments but no
// text (`buildModelContent` and the server's image-only replay). They are not
// something the user typed, so they must not come back into the editor.
const ATTACHMENT_ONLY_PLACEHOLDERS = new Set([
  'Please analyze the attached files.',
  'Please analyze the attached image.',
])

function isSendable(attachment: UIAttachment): boolean {
  return Boolean(attachment.data || attachment.path)
}

function normalizeAttachmentPath(path: string | undefined): string | undefined {
  return path?.replace(/\\/g, '/').replace(/^\.\//, '')
}

function referenceContextKey(attachment: UIAttachment): string {
  return JSON.stringify([
    attachment.lineStart,
    attachment.lineEnd ?? attachment.lineStart,
    attachment.diffSide,
    attachment.note?.trim() || undefined,
    attachment.quote?.trim() || undefined,
  ])
}

type AttachmentCandidate = { attachment: UIAttachment; paths: Array<string | undefined> }

function reconstructAttachments(
  leading: UIAttachment[],
  workspace: UIAttachment[],
  originals: UIAttachment[],
): UIAttachment[] {
  const unmatchedLeading = leading.map((attachment) => ({ attachment, paths: [attachment.path] }))
  const references: AttachmentCandidate[] = workspace.map((attachment) => ({ attachment, paths: [attachment.path] }))
  const findLeading = (path: string | undefined, exact: boolean) => {
    for (let index = unmatchedLeading.length - 1; index >= 0; index -= 1) {
      const candidatePath = unmatchedLeading[index]!.attachment.path
      if (exact
        ? normalizeAttachmentPath(candidatePath) === normalizeAttachmentPath(path)
        : pathsReferToSameFile(candidatePath, path)
      ) return index
    }
    return -1
  }
  // The composer sends upload paths first, then workspace paths in reference
  // order. Match from the end so a root-file selection cannot consume an upload
  // with the same suffix; retain every unmatched absolute transport path.
  for (let index = references.length - 1; index >= 0; index -= 1) {
    const reference = references[index]!
    let matchingIndex = findLeading(reference.attachment.path, true)
    if (matchingIndex < 0) matchingIndex = findLeading(reference.attachment.path, false)
    if (matchingIndex >= 0) {
      const [matched] = unmatchedLeading.splice(matchingIndex, 1)
      reference.paths.push(matched!.attachment.path)
      reference.attachment = { ...reference.attachment, path: matched!.attachment.path }
    }
  }

  const candidates: AttachmentCandidate[] = [...unmatchedLeading, ...references]
  const unmatchedOriginals = originals.filter((attachment) => attachment.referenceKind !== 'chat-selection')
  for (const candidate of candidates) {
    const matchingIndex = unmatchedOriginals.findIndex((original) =>
      original.path && candidate.paths.some((path) =>
        normalizeAttachmentPath(path) === normalizeAttachmentPath(original.path),
      ) && referenceContextKey(original) === referenceContextKey(candidate.attachment),
    )
    if (matchingIndex < 0) continue
    const [original] = unmatchedOriginals.splice(matchingIndex, 1)
    const metadata = Object.fromEntries(Object.entries(original!).filter(([, value]) => value !== undefined))
    candidate.attachment = { ...candidate.attachment, ...metadata, path: candidate.attachment.path }
  }
  // The display parser may already have lost a prefix on a reloaded message.
  // Its remaining bare chip is redundant with a recovered canonical path, but
  // distinct absolute paths and data-only uploads must survive.
  const extraAttachments = unmatchedOriginals.filter((original) =>
    !original.path || !candidates.some((candidate) => candidate.paths.some((path) =>
      normalizeAttachmentPath(path) === normalizeAttachmentPath(original.path),
    )),
  )
  return [...candidates.map((candidate) => candidate.attachment), ...extraAttachments]
}

function restoreEditInput(source: string, attachments: UIAttachment[]) {
  const hasImage = attachments.some(attachment => attachment.type === 'image')
  const sanitized = hasImage ? stripGeneratedImageMetadataLines(source) : source
  const referenceContext = splitSessionReferenceContext(sanitized)
  // Match transport paths separately so a relative workspace path cannot consume an upload.
  const leading = extractLeadingFileReferences(referenceContext.content)
  const parsed = extractRestoredUserDisplay(leading.content)
  return {
    content: parsed.content,
    attachments: reconstructAttachments(leading.attachments ?? [], parsed.attachments ?? [], attachments),
    sessionReferences: referenceContext.sessionReferences,
  }
}

/**
 * Rebuild what the user originally typed from the prompt that actually reached
 * the model. Parsing the model-facing text with the same reader history uses
 * makes a live bubble and its reloaded copy produce the same draft: leading
 * `@"path"` references and the workspace reference block become chips, the
 * session-reference envelope moves to `sessionReferences`, and the remaining
 * text is the prompt body.
 */
export function createUserMessageEditDraft(
  message: Pick<UserTextMessage, 'content' | 'modelContent' | 'commandInput' | 'attachments' | 'sessionReferences' | 'expertise'>,
): UserMessageEditDraft {
  const messageAttachments = message.attachments ?? []
  const source = message.commandInput ?? message.modelContent ?? message.content
  // Command arguments have already been split. Treat decoded examples as user text.
  const parsed = message.commandInput !== undefined
    ? { content: source, attachments: messageAttachments, sessionReferences: [] }
    : restoreEditInput(source, messageAttachments)
  const attachments = parsed.attachments
    .map((attachment, index) => ({
      ...attachment,
      id: `edit-attachment-${index}`,
      sendable: isSendable(attachment),
    }))

  const capabilities = projectCapabilityPills(parsed.content.trim())
  const body = capabilities.text
  const text = attachments.length > 0 && ATTACHMENT_ONLY_PLACEHOLDERS.has(body) ? '' : body

  return {
    text,
    attachments,
    ...(message.expertise && { expertise: message.expertise }),
    sessionReferences: message.sessionReferences ?? parsed.sessionReferences,
    ...(stripAgentTeamRequest(source).requested ? { agentTeam: true } : {}),
    ...(capabilities.mentions.length > 0 ? { mentions: capabilities.mentions } : {}),
  }
}

// The selection formatter fences each quoted message independently. Only
// the user's text after those fences can hold live capability/session pills.
function chatSelectionEnd(text: string): number {
  const header = 'Referenced chat context:'
  if (!text.startsWith(header)) return 0
  const selection = /\n(?:Assistant|User) message:\n(`{3,})\n[\s\S]*?\n\1(?=\n|$)/y
  selection.lastIndex = header.length
  let end = 0
  while (selection.test(text)) end = selection.lastIndex
  return end
}

/** Put the recorded session IDs into the editable document, so removing a
 * pill also removes its authority on the next send. Never infer an ID from text. */
export function withSessionMentions(draft: UserMessageEditDraft): UserMessageEditDraft {
  const references = normalizeSessionReferences(draft.sessionReferences)
  if (!references.length) return draft
  let text = draft.text
  let mentions = draft.mentions ?? []
  const bodyStart = chatSelectionEnd(text)
  for (const { sessionId } of references) {
    const ranges = findMentionRanges(text, mentions)
    if (ranges.some(({ mention }) => mention.kind === 'session' && mention.id === sessionId)) continue
    const mention: NewComposerMention = {
      kind: 'session', id: sessionId, label: sessionSourceTitle(sessionId), path: '', isDirectory: false,
    }
    const token = mentionToken(mention)
    const [start, duplicate] = tokenOccurrences(text, token).filter(position => position >= bodyStart)
    // The transcript records IDs, not offsets. Only reuse a standalone,
    // unambiguous label outside quoted context and other structured pills.
    if (start !== undefined && duplicate === undefined) {
      const end = start + token.length
      const standalone = (!start || /\s/.test(text[start - 1]!)) && (end === text.length || /\s/.test(text[end]!))
      if (standalone && !ranges.some(range => range.start < end && range.end > start)) {
        mentions = insertMentionIntoText(text, mentions, start, end, mention).mentions
        continue
      }
    }
    const prefix = text && !/\s$/.test(text) ? text + ' ' : text
    // This label came from metadata. It grants a removable reference without
    // inserting new words into the original prompt on retry.
    const inserted = insertMentionIntoText(prefix, mentions, prefix.length, prefix.length, { ...mention, modelText: '' })
    text = inserted.text
    mentions = inserted.mentions
  }
  return { ...draft, text, mentions, sessionReferences: [] }
}

/** Undo and a failed edit both restore the same editable prompt to the composer. */
export function userMessageComposerPrefill(draft: UserMessageEditDraft) {
  return {
    text: draft.text,
    attachments: draft.attachments.filter(attachment => attachment.sendable),
    ...(draft.agentTeam && { agentTeam: true }),
    ...(draft.sessionReferences.length > 0 && { sessionReferences: draft.sessionReferences }),
    ...(draft.mentions?.length && { mentions: draft.mentions }),
  }
}

/** Show skill/plugin sentences as the `@label` the user picked, remembering what each sends. */
function projectCapabilityPills(body: string): { text: string, mentions: ComposerMention[] } {
  const catalog = useCapabilityCatalogStore.getState().entries
  const pending: Array<{ mention: NewComposerMention, start: number }> = []
  const bodyStart = chatSelectionEnd(body)
  let text = body.slice(0, bodyStart)
  for (const segment of parseUserMessageSegments(body.slice(bodyStart))) {
    if (segment.type === 'text') {
      text += segment.text
    } else if (segment.type === 'command') {
      text += segment.name
    } else if (!segment.modelText) {
      text += `Skill(${segment.id})`
    } else {
      const known = catalog[capabilityKey(segment.type, segment.id)]
      const mention: NewComposerMention = {
        kind: segment.type,
        id: segment.id,
        label: known?.label ?? segment.label,
        ...(known?.icon ? { icon: known.icon } : {}),
        modelText: segment.modelText,
        path: '',
        isDirectory: false,
      }
      pending.push({ mention, start: text.length })
      text += mentionToken(mention)
    }
  }
  // The ordinal says which occurrence of the token is the pill, so a literal
  // `@label` typed earlier in the prompt cannot take its place.
  const mentions = pending.map(({ mention, start }) => ({
    ...mention,
    tokenOrdinal: tokenOccurrences(text, mentionToken(mention)).filter((position) => position < start).length,
  }))
  return { text, mentions }
}

/** Put back the model text of every pill still in the draft; a deleted pill sends nothing. */
export function expandCapabilityPills(text: string, mentions: ComposerMention[]): string {
  let result = ''
  let cursor = 0
  for (const range of findMentionRanges(text, mentions)) {
    const { mention } = range
    result += text.slice(cursor, range.start)
    if (mention.kind !== 'session' || mention.modelText !== '') result += mentionModelText(mention)
    cursor = range.end
  }
  return result + text.slice(cursor)
}

function hasReferenceContext(attachment: UIAttachment): boolean {
  return Boolean(
    attachment.lineStart ||
    attachment.note?.trim() ||
    attachment.quote?.trim() ||
    attachment.diffSide ||
    attachment.hunkId,
  )
}

function toWorkspaceReference(attachment: EditableAttachment): WorkspaceChatReference {
  return {
    id: attachment.id,
    kind: attachment.diffSide || attachment.hunkId
      ? 'code-comment'
      : attachment.lineStart
        ? 'code-selection'
        : 'file',
    path: attachment.path!,
    name: attachment.name,
    isDirectory: attachment.isDirectory,
    lineStart: attachment.lineStart,
    lineEnd: attachment.lineEnd,
    diffSide: attachment.diffSide,
    hunkId: attachment.hunkId,
    note: attachment.note,
    quote: attachment.quote,
  }
}

/**
 * Turn an edited draft back into `sendMessage` arguments, in the same shape the
 * composer produces (`ChatInput` handleSubmit): the workspace reference prompt
 * goes in front of the text, and every file keeps travelling as an attachment
 * so the server still prefixes its `@"path"`.
 */
export function buildUserMessageResendPayload(
  draft: UserMessageEditDraft,
  labels: { contextReferencesOnly: (count: number) => string },
  expertise = draft.expertise,
): UserMessageResendPayload | null {
  const text = draft.text.trim()
  const sendable = draft.attachments.filter((attachment) => attachment.sendable)
  const context = userMessageEditContext(draft)
  const prompt = expandCapabilityPills(text, draft.mentions ?? []).trim()
  if (!prompt && sendable.length === 0) return null
  const content = [context, prompt].filter(Boolean).join('\n\n')
  const sessionReferences = draft.sessionReferences.length
    ? draft.sessionReferences
    : getSessionReferences(draft.text, draft.mentions ?? [])

  const attachments: AttachmentRef[] = sendable.map((attachment) =>
    attachment.type === 'image'
      ? {
          type: 'image',
          name: attachment.name,
          mimeType: attachment.mimeType,
          ...(attachment.data ? { data: attachment.data } : { path: attachment.path }),
        }
      : {
          type: 'file',
          name: attachment.name,
          path: attachment.path,
          data: attachment.data,
          mimeType: attachment.mimeType,
          isDirectory: attachment.isDirectory,
          lineStart: attachment.lineStart,
          lineEnd: attachment.lineEnd,
          note: attachment.note,
          quote: attachment.quote,
        },
  )

  const displayAttachments: AttachmentRef[] = sendable.map(({ id: _id, sendable: _sendable, ...attachment }) => attachment)

  return {
    content,
    attachments,
    options: {
      ...(expertise ? { expertise } : {}),
      ...(sessionReferences.length > 0 ? { sessionReferences } : {}),
      displayContent: text || labels.contextReferencesOnly(sendable.length),
      displayAttachments,
    },
    droppedAttachmentCount: draft.attachments.length - sendable.length,
  }
}

/** The non-editable prefix is also needed if the user edits a paused recovery. */
export function userMessageEditContext(draft: UserMessageEditDraft): string {
  const prompt = formatWorkspaceReferencePrompt(draft.attachments
    .filter(attachment => attachment.sendable && attachment.type === 'file' && attachment.path && hasReferenceContext(attachment))
    .map(toWorkspaceReference))
  return draft.agentTeam ? withAgentTeamRequest(prompt) : prompt
}

/** User turns after `messageId` that a rewind to it would delete. */
export function countLaterUserTurns(messages: UIMessage[], messageId: string): number {
  const targetIndex = messages.findIndex((message) => message.id === messageId)
  if (targetIndex < 0) return 0
  let count = 0
  for (let index = targetIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]!
    if (
      message.type === 'user_text' &&
      !message.pending &&
      !message.optimisticQueued &&
      !message.teammateFrom
    ) count += 1
  }
  return count
}
