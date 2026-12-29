import { printParseErrorCode, visit } from 'jsonc-parser'

const previewFields = new Set([
  'file_path', 'filePath', 'path', 'command', 'pattern', 'url', 'query', 'description',
  'content', 'new_string',
])

// The scanner can report EOF instead of an earlier bad escape. Validate open
// text before displaying it, dropping only the unfinished final escape.
function textPrefix(token: string): string | undefined {
  try {
    const value = JSON.parse(token + '"') as string
    return value.replace(/[\ud800-\udbff]$/, '')
  } catch {
    const prefix = token.replace(/\\(?:u[\da-fA-F]{0,3})?$/, '')
    if (prefix === token) return undefined
    try {
      const value = JSON.parse(prefix + '"') as string
      return value.replace(/[\ud800-\udbff]$/, '')
    } catch {
      return undefined
    }
  }
}

/** Presentation only. The completion event supplies the actual tool input. */
export function buildPartialToolInputPreview(
  source: string,
  previousInput?: unknown,
): Record<string, unknown> {
  const previous = previousInput && typeof previousInput === 'object' && !Array.isArray(previousInput)
    ? previousInput
    : {}
  const preview: Record<string, unknown> = { ...previous }
  if (!source.trimStart().startsWith('{')) return preview
  if (source.trimEnd().endsWith('}')) {
    try {
      return { ...previous, ...JSON.parse(source) }
    } catch {
      // A nested object may have closed before its parent.
    }
  }

  let openString = -1
  let invalid = false
  try {
    visit(source, {
      onError(code, offset, length) {
        if (printParseErrorCode(code) === 'UnexpectedEndOfString' && offset + length === source.length) {
          openString = offset
        } else {
          invalid = true
        }
      },
      onObjectProperty(key, offset, _length, _line, _column, path) {
        // A repeated key supersedes its old value, even if its type changes.
        if (!invalid && offset !== openString && path().length === 0 && previewFields.has(key)) {
          delete preview[key]
        }
      },
      onLiteralValue(value, offset, _length, _line, _column, path) {
        if (invalid || typeof value !== 'string') return
        const keys = path()
        const key = keys[0]
        if (keys.length !== 1 || typeof key !== 'string' || !previewFields.has(key)) return
        if (offset !== openString) {
          preview[key] = value
        } else if (key === 'content' || key === 'new_string') {
          const prefix = textPrefix(source.slice(offset))
          if (prefix !== undefined) preview[key] = prefix
        }
      },
    }, { disallowComments: true })
  } catch (error) {
    // The visitor is recursive. A deeply nested fragment must not break the stream.
    if (!(error instanceof RangeError)) throw error
  }
  return preview
}
