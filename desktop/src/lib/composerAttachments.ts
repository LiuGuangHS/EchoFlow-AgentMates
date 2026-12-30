import type { WorkspaceChatReference } from '../stores/workspaceChatContextStore'
import type { AttachmentRef } from '../types/chat'
import { isInlineImagePath } from './attachmentImages'
import { isDesktopRuntime } from './desktopRuntime'
import { getDesktopHost } from './desktopHost'
import { encodePhoneBlob, getPhoneWorkspace } from './phoneWorkspace'
import { isReviewReference } from './workspace/reviewNote'
import { PHONE_MESSAGE_LIMIT_BYTES } from '../../../src/shared/phoneWorkspace'
import type { PromptCommandSelection } from '../../../src/shared/promptCommand'

export type ComposerAttachment = {
  id: string
  name: string
  type: 'image' | 'file'
  path?: string
  mimeType?: string
  previewUrl?: string
  data?: string
  isDirectory?: boolean
  lineStart?: number
  lineEnd?: number
  diffSide?: 'old' | 'new'
  hunkId?: string
  note?: string
  referenceKind?: 'chat-selection'
  sourceRole?: 'user' | 'assistant'
  referencePath?: string
  quote?: string
}

export function workspaceReferenceToAttachment(reference: WorkspaceChatReference) {
  const selection = reference.kind === 'chat-selection'
  return {
    id: reference.id,
    name: reference.name,
    type: 'file' as const,
    referenceKind: selection ? 'chat-selection' as const : undefined,
    ...(selection && reference.sourceRole && { sourceRole: reference.sourceRole }),
    ...(reference.contextOnly && { referencePath: reference.path }),
    path: selection || reference.contextOnly ? undefined : reference.path,
    isDirectory: reference.isDirectory,
    lineStart: reference.lineStart,
    lineEnd: reference.lineEnd,
    diffSide: reference.diffSide,
    hunkId: reference.hunkId,
    ...(isReviewReference(reference) && { review: { snapshot: reference.snapshot, version: reference.version } }),
    note: reference.note,
    quote: reference.quote,
  }
}

/** The CLI resolves absolute paths. The editor and retry queue use the original labels and ranges. */
export function composerMessageAttachments(
  attachments: readonly ComposerAttachment[],
  references: readonly WorkspaceChatReference[] = [],
  selectedCommand?: PromptCommandSelection,
) {
  const payload: AttachmentRef[] = []
  const displayAttachments: AttachmentRef[] = []
  for (const attachment of attachments) {
    const { type, name, path, data, mimeType, isDirectory, lineStart, lineEnd, note, quote, referenceKind, diffSide, hunkId } = attachment
    if (referenceKind === 'chat-selection') {
      displayAttachments.push({ type: 'file', name, referenceKind, note, quote, sourceRole: attachment.sourceRole })
      continue
    }
    if (attachment.referencePath && !path && !data) {
      displayAttachments.push({ type, name, referencePath: attachment.referencePath, lineStart, lineEnd, diffSide, note, quote })
      continue
    }
    // Sharing the upload object lets the phone queue store the data URL once.
    const upload = { type, name, path, data, mimeType, isDirectory, lineStart, lineEnd, note, quote }
    payload.push(upload)
    displayAttachments.push(diffSide || hunkId ? { ...upload, diffSide, hunkId } : upload)
  }
  for (const reference of references) {
    const { id: _id, review: _review, ...visible } = workspaceReferenceToAttachment(reference)
    // After the XML echo, command edits rely on the chips for both the
    // quoted location and the upload. Keep their distinct paths on the row.
    if (selectedCommand && visible.path && reference.absolutePath) {
      if (reference.kind !== 'file' || reference.lineStart || reference.note || reference.quote) {
        visible.referencePath = visible.path
      }
      visible.path = reference.absolutePath
    }
    displayAttachments.push(visible)
    if (reference.kind === 'chat-selection' || reference.contextOnly) continue
    const { name, path, isDirectory, lineStart, lineEnd, note, quote } = reference
    payload.push({ type: 'file', name, path: reference.absolutePath ?? path, isDirectory, lineStart, lineEnd, note, quote })
  }
  return { payload, displayAttachments }
}

function nextAttachmentId() {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function getFileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/g, '')
  return normalized.split(/[\\/]/).filter(Boolean).pop() || filePath
}

export function pathToComposerAttachment(filePath: string): ComposerAttachment {
  return {
    id: nextAttachmentId(),
    // Path-only attachments still have to be classified, otherwise a pasted image
    // renders as a generic file chip instead of a preview (the gallery resolves the
    // preview from the path via the local server, so the payload stays path-only).
    type: isInlineImagePath(filePath) ? 'image' : 'file',
    name: getFileNameFromPath(filePath),
    path: filePath,
  }
}

export function pathsToComposerAttachments(filePaths: string[]): ComposerAttachment[] {
  return filePaths
    .filter((filePath) => typeof filePath === 'string' && filePath.length > 0)
    .map(pathToComposerAttachment)
}

export function dataTransferHasFiles(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types ?? [])
  const items = Array.from(dataTransfer.items ?? [])
  return (
    types.includes('Files') ||
    dataTransfer.files.length > 0 ||
    items.some((item) => item.kind === 'file')
  )
}

export function getDataTransferFiles(dataTransfer: DataTransfer): File[] {
  const files = Array.from(dataTransfer.files ?? [])
  const itemFiles = Array.from(dataTransfer.items ?? []).flatMap((item) => {
    if (item.kind !== 'file') return []
    const file = item.getAsFile()
    return file ? [file] : []
  })
  return itemFiles.length > files.length ? itemFiles : files
}

export async function dataTransferToComposerAttachments(dataTransfer: DataTransfer): Promise<ComposerAttachment[]> {
  return filesToComposerAttachments(getDataTransferFiles(dataTransfer))
}

export async function selectNativeFileAttachments(): Promise<ComposerAttachment[] | null> {
  const host = getDesktopHost()
  if (!host.isDesktop || !host.capabilities.dialogs) return null

  try {
    const selected = await host.dialogs.open({
      multiple: true,
      directory: false,
    })
    const paths = normalizeDialogSelection(selected)
    return pathsToComposerAttachments(paths)
  } catch (error) {
    console.warn('[attachments] Native file picker failed; falling back to browser file input', error)
    return null
  }
}

function dataUrlPrefix(file: File) {
  return `data:${file.type || 'application/octet-stream'};base64,`
}

// Inline bytes are a lower bound. The final send still checks the complete UTF-8 frame.
export function assertPhoneAttachmentBudget(remote: boolean, bytes: number) {
  if (bytes >= PHONE_MESSAGE_LIMIT_BYTES[remote ? 'remote' : 'lan']) {
    throw new DOMException('Attachments too large', 'QuotaExceededError')
  }
}

export async function filesToComposerAttachments(
  files: FileList | File[],
  inline = false,
  { signal, attachedBytes = 0 }: { signal?: AbortSignal; attachedBytes?: number } = {},
): Promise<ComposerAttachment[]> {
  const entries = Array.from(files)
  const workspace = getPhoneWorkspace()
  if (!workspace) return Promise.all(entries.map(file => fileToComposerAttachment(file, inline)))

  const bytes = entries.reduce((sum, file) =>
    sum + dataUrlPrefix(file).length + 4 * Math.ceil(file.size / 3), attachedBytes)
  assertPhoneAttachmentBudget(workspace.remote, bytes)
  const attachments: ComposerAttachment[] = []
  for (const file of entries) {
    const data = await encodePhoneBlob(file, signal)
    if (getPhoneWorkspace() !== workspace) throw new DOMException('Workspace changed', 'AbortError')
    attachments.push(inlineComposerAttachment(file.name, file.type, dataUrlPrefix(file) + data))
  }
  return attachments
}

function normalizeDialogSelection(selected: string | string[] | null): string[] {
  if (!selected) return []
  const paths = Array.isArray(selected) ? selected : [selected]
  return paths.filter((filePath) => typeof filePath === 'string' && filePath.length > 0)
}

function getNativeFilePath(file: File): string | undefined {
  const path = getDesktopHost().files.getPathForFile(file)
  return path.length > 0 ? path : undefined
}

export function inlineComposerAttachment(name: string, mimeType: string, data: string): ComposerAttachment {
  const isImage = mimeType.startsWith('image/')
  return {
    id: nextAttachmentId(),
    name,
    type: isImage ? 'image' : 'file',
    mimeType: mimeType || undefined,
    previewUrl: isImage ? data : undefined,
    data,
  }
}

async function fileToComposerAttachment(file: File, inline: boolean): Promise<ComposerAttachment> {
  const nativePath = !inline && isDesktopRuntime() ? getNativeFilePath(file) : undefined
  if (nativePath) {
    return pathToComposerAttachment(nativePath)
  }

  return inlineComposerAttachment(file.name, file.type, await readFileAsDataUrl(file))
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error(`Failed to read ${file.name}`))
    reader.readAsDataURL(file)
  })
}
