export const MAX_PREVIEW_CHARS = 30_000
export const MAX_HIGHLIGHT_LINE_LENGTH = 8_192

export function previewHead(text: string): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text
  return text.slice(0, MAX_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '')
}
