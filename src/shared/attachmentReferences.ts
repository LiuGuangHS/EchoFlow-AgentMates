type Attachment = {
  type: 'file' | 'image'
  name?: string
  path?: string
  mimeType?: string
  isDirectory?: boolean
}

export function isInlineImagePath(pathOrName?: string) {
  return !!pathOrName && /\.(png|jpe?g|gif|webp)$/i.test(pathOrName)
}

export function isInlineImageAttachment(attachment: Attachment) {
  if (attachment.isDirectory) return false
  return attachment.type === 'image' || !!attachment.mimeType?.startsWith('image/') ||
    isInlineImagePath(attachment.path ?? attachment.name)
}

export function uploadName(attachment: Attachment, extension?: string) {
  const fallback = extension ? `${attachment.type}-attachment.${extension}` : ''
  return (attachment.name || fallback).replace(/[^a-zA-Z0-9._-]/g, '_')
}

// The stored file reflects the encoded image even if its original suffix was different.
export function imageUpload(attachment: Attachment, mediaType: string) {
  const format = mediaType.split('/').pop()?.split('+')[0]?.toLowerCase() || 'png'
  const extension = format === 'jpg' ? 'jpeg' : format
  const stem = uploadName(attachment, extension).replace(/\.[a-z0-9]+$/i, '')
  return { extension, name: `${stem}.${extension}` }
}

export const attachmentOnlyPlaceholder = (text: string) =>
  text === 'Please analyze the attached files.' ||
  text === 'Please analyze the attached image.'

export function attachmentName(path: string) {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const name = normalized.split('/').pop() || path
  return normalized.includes('/uploads/')
    ? name.replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-/i, '')
    : name
}

/** Desktop transcripts prefix uploaded materials with quoted @file references. */
export function restoreFileReferences(text: string) {
  let remaining = text
  const attachments: { type: 'image' | 'file'; path: string; name: string }[] = []
  while (true) {
    const match = remaining.match(/^@"([^"]+)"\s*/)
    if (!match) break
    const path = match[1]!
    const name = attachmentName(path)
    attachments.push({
      type: isInlineImagePath(name) ? 'image' : 'file',
      name,
      path,
    })
    remaining = remaining.slice(match[0].length)
  }
  return {
    text: attachments.length && attachmentOnlyPlaceholder(remaining.trim()) ? '' : remaining,
    attachments,
  }
}
