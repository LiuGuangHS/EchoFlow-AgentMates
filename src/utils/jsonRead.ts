import { visit } from 'jsonc-parser/lib/esm/main.js'

/**
 * Leaf stripBOM — extracted from json.ts to break settings → json → log →
 * types/logs → … → settings. json.ts imports this for its memoized+logging
 * safeParseJSON; leaf callers that can't import json.ts use stripBOM +
 * jsonParse inline (syncCacheState does this).
 *
 * UTF-8 BOM (U+FEFF): PowerShell 5.x writes UTF-8 with BOM by default
 * (Out-File, Set-Content). We can't control user environments, so strip on
 * read. Without this, JSON.parse fails with "Unexpected token".
 */

const UTF8_BOM = '\uFEFF'

export function stripBOM(content: string): string {
  return content.startsWith(UTF8_BOM) ? content.slice(1) : content
}

/** Legacy PowerShell can write UTF-16LE with a BOM. Reject damaged bytes
 * before a read/modify/write can replace them with U+FFFD. */
export function decodeJsonText(bytes: Uint8Array, { preserveBOM = false } = {}): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true, ignoreBOM: preserveBOM }).decode(bytes)
}

/** An otherwise valid object with ambiguous fields may hide a newer schema.
 * Keep this distinct from malformed input handled by recovery and quarantine. */
export class AmbiguousJsonError extends Error {}

// JSON.parse rounds e.g. 1.0000000000000001 to 1. Check the decimal point
// against the original digits without expanding unbounded exponents.
function exactInteger(source: string, value: number): boolean {
  if (source === String(value)) return true
  const [coefficient, exponent = '0'] = source.replace(/^-/, '').split(/[Ee]/)
  const [whole, fraction = ''] = coefficient!.split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return value === 0
  const integer = String(Math.abs(value))
  return value !== 0 && digits.length + Number(exponent) - fraction.length === integer.length
    && digits.replace(/0+$/, '') === integer.replace(/0+$/, '')
}

export type VersionField = (path: readonly (string | number)[]) => boolean

export function assertUnambiguousJson(text: string, isVersionField?: VersionField): void {
  const scopes: Set<string>[] = []
  visit(text, {
    onObjectBegin() { scopes.push(new Set()) },
    onObjectProperty(key) {
      const keys = scopes.at(-1)!
      if (keys.has(key)) throw new AmbiguousJsonError('Duplicate JSON key in stored data')
      keys.add(key)
    },
    onObjectEnd() { scopes.pop() },
    onLiteralValue(number, offset, length, _line, _column, getPath) {
      if (typeof number !== 'number' || !Number.isSafeInteger(number)) return
      const path = getPath()
      const rootVersion = path.length === 1 && (path[0] === 'version' || path[0] === 'schemaVersion')
      if (!rootVersion && !isVersionField?.(path)) return
      if (!exactInteger(text.slice(offset, offset + length), number)) {
        throw new AmbiguousJsonError('Rounded JSON version in stored data')
      }
    },
  })
}

export function parseStoredJson(
  text: string,
  { reviver, isVersionField }: { reviver?: typeof preserveStoredNumber; isVersionField?: VersionField } = {},
): unknown {
  const value: unknown = reviver ? JSON.parse(text, reviver) : JSON.parse(text)
  assertUnambiguousJson(text, isVersionField)
  return value
}

function rawNumber(source: string) {
  const { rawJSON } = JSON as JSON & { rawJSON?: (source: string) => unknown }
  if (!rawJSON) throw new Error('Cannot preserve a stored JSON number')
  return rawJSON(source)
}

/** A lossless JSON number is still a scalar when validating or merging records. */
export function isRawJsonValue(value: unknown): boolean {
  const { isRawJSON } = JSON as JSON & { isRawJSON?: (value: unknown) => boolean }
  return isRawJSON?.(value) ?? false
}

/** Private registry/merge snapshots have several inputs and no single
 * previous document. Keep lossy numbers distinct through conflict checks. */
export function preserveStoredNumber(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== 'number') return value
  if (!context?.source) throw new Error('Cannot determine stored JSON number')
  if (Number.isSafeInteger(value) && exactInteger(context.source, value) && !Object.is(value, -0)) return value
  return JSON.stringify(value) === context.source ? value : rawNumber(context.source)
}

function hasStringId(value: unknown): value is { id: string } {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
}

// A provider can move when another record is removed. Match keyed rows by
// identity before looking up their extension fields, even if two IDs round to
// the same JS number.
function updatedParent(before: unknown, after: unknown, path: (string | number)[]) {
  for (const key of path) {
    if (!before || typeof before !== 'object' || !after || typeof after !== 'object') return
    const sameLength = Array.isArray(before) && Array.isArray(after) && before.length === after.length
    before = Reflect.get(before, key)
    if (Array.isArray(after) && hasStringId(before)) {
      const id = before.id
      const current = Reflect.get(after, key)
      if (sameLength && hasStringId(current) && current.id === id) {
        after = current
      } else {
        const matches = after.filter(item => hasStringId(item) && item.id === id)
        if (matches.length > 1) throw new AmbiguousJsonError('Ambiguous stored record after a collection edit')
        after = matches[0]
      }
    } else {
      if (!Object.hasOwn(after, key)) return
      after = Reflect.get(after, key)
    }
  }
  return after && typeof after === 'object' ? after : undefined
}

/** Keep public read values as ordinary JS numbers. Only restore an original
 * numeric token at publication if the corresponding field still has its value. */
export function stringifyJsonUpdate(value: unknown, previous?: Uint8Array): string {
  if (!previous || !value || typeof value !== 'object' || !Object.keys(value).length) {
    return JSON.stringify(value, null, 2)
  }
  const text = decodeJsonText(previous)
  const tokens = new WeakMap<object, Map<string, unknown>>()
  let original: unknown
  visit(text, {
    onLiteralValue(number, offset, length, _line, _column, getPath) {
      if (typeof number !== 'number') return
      const source = text.slice(offset, offset + length)
      if (JSON.stringify(number) === source) return
      const path = getPath()
      const key = path.pop()
      if (key === undefined) return
      original ??= JSON.parse(text)
      const parent = updatedParent(original, value, path)
      if (!parent || !Object.hasOwn(parent, key) || !Object.is(Reflect.get(parent, key), number)) return
      const fields = tokens.get(parent) ?? new Map<string, unknown>()
      fields.set(String(key), rawNumber(source))
      tokens.set(parent, fields)
    },
  })
  return JSON.stringify(value, function (key, field) {
    return tokens.get(this)?.get(key) ?? field
  }, 2)
}
