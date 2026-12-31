import type { AttachmentRef } from '../../../src/server/ws/events'
import { stripAgentTeamRequest, withAgentTeamRequest } from '../../../src/shared/agentTeamRequest'
import { attachmentName } from '../../../src/shared/attachmentReferences'
import { PHONE_MESSAGE_LIMIT_BYTES as MESSAGE_LIMIT_BYTES } from '../../../src/shared/phoneWorkspace'
import { matchPromptCommand, type PromptCommandSelection } from '../../../src/shared/promptCommand'
import type { ApiClient } from './client'
import { validSessionTarget } from './composerReferences'
import { projectKey } from './newTask'
import type { ChatItem, ClientMessage, Host, RuntimeConfig } from './types'

export { attachmentName, attachmentOnlyPlaceholder, restoreFileReferences } from '../../../src/shared/attachmentReferences'

/** Existing sessions use their established binding. A new draft uses the selected provider and model. */
export async function optimizeDraft(client: Pick<ApiClient, 'post'>, text: string, signal: AbortSignal,
  sessionId?: string, target?: Pick<RuntimeConfig, 'providerId' | 'modelId'>) {
  if (!text.trim() || text.length > 64_000) throw new Error('请输入 1 到 64000 个字符的草稿。')
  const path = sessionId ? '/' + encodeURIComponent(sessionId) : ''
  const body = target && !sessionId ? { text, providerId: target.providerId, modelId: target.modelId } : { text }
  const result = await client.post<{ text: string }>('/api/sessions' + path + '/optimize-draft', body,
    { signal, timeoutMs: 125_000 })
  if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('没有返回可用的草稿。')
  return result.text
}

export type ComposerAttachment = AttachmentRef & {
  id: string
  uri?: string
  bytes: number
}

export type EditMaterial = {
  source: AttachmentRef
  attachment?: ComposerAttachment
}

/** A stored path identifies the original slot, never a file the phone may read or forward. */
export function editAttachment(file: AttachmentRef): ComposerAttachment | undefined {
  const { data, type } = file
  if (file.isDirectory || typeof data !== 'string' || !data || data.length % 4 === 1 ||
      (data.endsWith('=') && data.length % 4 !== 0) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  const name = attachmentName(file.name || '').replace(/[\x00-\x1f]/g, '') || (type === 'image' ? '图片' : '文件')
  const attachment = attachmentFromBase64({ name, base64: data, mimeType: file.mimeType || 'application/octet-stream' })
  if (attachment.type !== type || ('bytes' in file && file.bytes !== attachment.bytes)) return
  if ('id' in file && typeof file.id === 'string' && file.id) attachment.id = file.id
  return attachment
}

export function sameEditMaterials(materials: EditMaterial[], files: ChatItem['attachments']) {
  return files?.length === materials.length && materials.every(({ source }, index) => {
    const file = files[index]
    return file.type === source.type && file.path === source.path && file.data === source.data &&
      file.name === source.name && file.mimeType === source.mimeType && file.isDirectory === source.isDirectory
  })
}

/** A pick belongs to the catalog on the original connection and project. Only the selection goes on the wire. */
export type ComposerCommand = {
  selectedCommand?: PromptCommandSelection
  commandTarget?: { client: ApiClient; workDir?: string }
}

export function matchesCommandTarget(target: ComposerCommand['commandTarget'], client: ApiClient | null, workDir?: string | null) {
  return !target || (!!client && (target.client === client || target.client.sameConnection(client)) &&
    (target.workDir === undefined || projectKey(target.workDir) === projectKey(workDir ?? '')))
}

export function editComposerCommand(
  current: ComposerCommand,
  draft: string,
  selection: PromptCommandSelection | null | undefined,
  client: ApiClient | null,
  workDir?: string | null,
) {
  // Typing can keep a pick, but only a new explicit choice may change its target.
  const commandTarget = selection && client ? { client, workDir: workDir ?? undefined } : current.commandTarget
  const selectedCommand = client && matchesCommandTarget(commandTarget, client, workDir)
    ? matchPromptCommand(draft, selection === undefined ? current.selectedCommand : selection)
    : undefined
  return { selectedCommand, commandTarget: selectedCommand ? commandTarget : undefined }
}

export type SkillCommand = {
  name: string
  description: string
  kind?: 'skill' | 'command' | 'plugin' | 'agent'
  argumentHint?: string
  /** 命令来自哪里：用户、项目、插件……（电脑给什么就是什么）。 */
  source?: string
}

export function visibleMessageText(text: string) {
  // The team switch wraps the whole prompt. Tags after a command are its arguments.
  return draftSkill(text) ? text : stripAgentTeamRequest(text).content
}
// Same generated formats as desktop/src/stores/chatStore.ts. These are only
// consumed with a real history image or an optimistic image attachment.
const simpleImageSource = /^\[Image source: (.+)\]$/
const detailedImageSource =
  /^\[Image: source: (.+?)(?:, original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.)?\]$/
const imageResizeMetadata =
  /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/
export function parseImageMetadata(
  text: string
): { path?: string } | undefined {
  const line = text.trim()
  const path =
    line.match(simpleImageSource)?.[1] ?? line.match(detailedImageSource)?.[1]
  return path
    ? { path }
    : imageResizeMetadata.test(line)
      ? {}
      : undefined
}
/** Only remove the server-appended suffix, bounded by known image count. */
export function restoreImageReplay(text: string, imageCount: number) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const metadata: { path?: string }[] = []
  while (imageCount > metadata.length && lines.length) {
    const parsed = parseImageMetadata(lines[lines.length - 1])
    if (!parsed) break
    metadata.unshift(parsed)
    lines.pop()
  }
  return {
    text: metadata.length ? lines.join('\n').trim() : text,
    metadata,
  }
}
export function applyImageMetadata(
  attachments: AttachmentRef[],
  metadata: { path?: string }[]
): AttachmentRef[] {
  let imageIndex = 0
  return attachments.map((attachment) => {
    if (attachment.type !== 'image') return attachment
    const path = metadata[imageIndex++]?.path
    return path
      ? { ...attachment, path, name: attachment.name || attachmentName(path) }
      : attachment
  })
}
export function buildComposerMessage(
  text: string,
  attachments: ComposerAttachment[],
  team: boolean,
  sessionReferences?: ChatItem['sessionReferences'],
  selection?: PromptCommandSelection
): Extract<ClientMessage, { type: 'user_message' }> {
  const content = text.trim()
  if (!content && !attachments.length)
    throw new Error('请先写下消息或添加材料。')
  if (sessionReferences && (sessionReferences.length > 20 || sessionReferences.some(ref => !validSessionTarget(ref?.sessionId))))
    throw new Error('引用会话无效，请重新选择。')
  const selectedCommand = team ? undefined : matchPromptCommand(content, selection)
  return {
    type: 'user_message',
    ...(selectedCommand && { selectedCommand }),
    ...(sessionReferences?.length ? { sessionReferences: sessionReferences.map(({ sessionId }) => ({ sessionId })) } : {}),
    content: team ? withAgentTeamRequest(content) : content,
    ...(attachments.length
      ? {
          attachments: attachments.map(
            ({ type, name, data, mimeType, path }) => ({
              type,
              name,
              data,
              mimeType,
              ...(path ? { path } : {}),
            })
          ),
        }
      : {}),
  }
}
export { MESSAGE_LIMIT_BYTES }

export function validateMessageSize(
  message: ClientMessage,
  auth: Host['auth']
) {
  // A queued draft may be sent later with a longer command sequence number.
  validateEncodedMessageSize(JSON.stringify({ cseq: Number.MAX_SAFE_INTEGER, ...message }), auth)
}

export function validateEncodedMessageSize(text: string, auth: Host['auth']) {
  const bytes = new TextEncoder().encode(text).length
  const limit = MESSAGE_LIMIT_BYTES[auth === 'remote' ? 'remote' : 'lan']
  if (bytes >= limit)
    throw new Error(
      auth === 'remote'
        ? '材料超过远程连接的 1 MB 限制，请减少附件或改用局域网。'
        : '材料总量超过 8 MB，请拆分发送。'
    )
}
export function attachmentFromBase64(input: {
  name: string
  base64: string
  mimeType: string
  uri?: string
}): ComposerAttachment {
  const data = input.base64.replace(/^data:[^;,]*;base64,/, '')
  if (!data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new Error('没有读取到有效的附件内容，请重新选择。')
  const image = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(
    input.mimeType
  )
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: image ? 'image' : 'file',
    name: input.name,
    mimeType: input.mimeType,
    data,
    uri: input.uri,
    bytes:
      Math.floor(data.length * 0.75) -
      (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0),
  }
}
export function persistedMessageId(item: ChatItem): string | null {
  return item.sourceMessageId && !item.pending && !item.parentToolUseId
    ? item.sourceMessageId
    : null
}

/** A reply makes the question eligible. The selected record remains the cutoff. */
export function forkTargetMessageId(
  item: ChatItem,
  items: readonly ChatItem[],
  completedReplies?: WeakSet<ChatItem>
): string | null {
  function confirmed(row: ChatItem) {
    return !row.pending && !row.parentToolUseId && !row.teammateFrom && !row.isError &&
      !row.awaitingReplay && (!row.delivery || row.delivery === 'confirmed')
  }
  const target = persistedMessageId(item)
  if (!target?.trim() || !confirmed(item)) return null
  const index = items.indexOf(item)
  if (index < 0) return null

  function answered(row: ChatItem) {
    if (row.type !== 'assistant' || !confirmed(row) || (!row.text.trim() && !row.attachments?.length)) return false
    // Stopping a stream also clears pending. Only message_complete confirms live text.
    return row.id.startsWith('live:') ? completedReplies?.has(row) : !!persistedMessageId(row)?.trim()
  }

  // A page of older history may start in the middle of a turn.
  if (item.type === 'assistant') return answered(item) ? target : null
  if (item.type !== 'user') return null
  for (let i = index + 1; i < items.length; i++) {
    const row = items[i]
    if (row.parentToolUseId) continue
    if (row.type === 'user' && row.sourceMessageId !== target) break
    if (row.type === 'error' || (row.type === 'system' && row.text === '已停止')) break
    if (answered(row)) return target
  }
  return null
}

export function withSkill(text: string, skill: SkillCommand): string {
  if (!skill.name.trim() || /[\r\n\s]/.test(skill.name))
    throw new Error('返回的技能名称无效。')
  return `/${skill.name.replace(/^\//, '')}${text.trim() ? ` ${text.trim()}` : ' '}`
}

/** 附件大小：1 MB 以上保留一位小数，以下按 KB 向上取整。 */
export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes >= 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`
}
/** 草稿以“/技能名 ”开头时，这个技能就是这条消息正在用的。 */
export function draftSkill(text: string): string | null {
  const match = text.match(/^\/([^\s/]+)(?:\s|$)/)
  return match ? match[1] : null
}
/** 选图时压缩到的长边，以及单个文件的上限（chatMaterials 使用同一组数值）。 */
export const IMAGE_MAX_EDGE = 1280
export const FILE_MAX_BYTES = 6 * 1024 * 1024
/** 材料面板脚注，数值全部来自真实上限。 */
export function materialsFootnote() {
  return `图片会压缩到长边 ${IMAGE_MAX_EDGE}，单个文件不超过 ${formatBytes(FILE_MAX_BYTES)}。这条消息在局域网下最多 ${formatBytes(MESSAGE_LIMIT_BYTES.lan)}，公网 ${formatBytes(MESSAGE_LIMIT_BYTES.remote)}。`
}
