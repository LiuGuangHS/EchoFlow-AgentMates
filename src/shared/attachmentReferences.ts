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
      type: /\.(?:png|jpe?g|gif|webp)$/i.test(name) ? 'image' : 'file',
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
