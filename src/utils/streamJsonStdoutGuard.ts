import { StringDecoder } from 'node:string_decoder'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'

/**
 * Sentinel written to stderr ahead of any diverted non-JSON line, so that
 * log scrapers and tests can grep for guard activity.
 */
export const STDOUT_GUARD_MARKER = '[stdout-guard]'

let resetGuard: (() => void) | undefined

function isJsonLine(line: string): boolean {
  // Empty lines are tolerated in NDJSON streams — treat them as valid so a
  // trailing newline or a blank separator doesn't trip the guard.
  if (line.length === 0) {
    return true
  }
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

/**
 * Install a runtime guard on process.stdout.write for --output-format=stream-json.
 *
 * SDK clients consuming stream-json parse stdout line-by-line as NDJSON. Any
 * stray write — a console.log from a dependency, a debug print that slipped
 * past review, a library banner — breaks the client's parser mid-stream with
 * no recovery path.
 *
 * This guard wraps process.stdout.write at the same layer the asciicast
 * recorder does (see asciicast.ts). Writes are buffered until a newline
 * arrives, then each complete line is JSON-parsed. Lines that parse are
 * forwarded to the real stdout; lines that don't are diverted to stderr
 * tagged with STDOUT_GUARD_MARKER so they remain visible without corrupting
 * the JSON stream.
 *
 * The blessed JSON path (structuredIO.write → writeToStdout → stdout.write)
 * always emits `ndjsonSafeStringify(msg) + '\n'`, so it passes straight
 * through. Only out-of-band writes are diverted.
 *
 * Installing twice is a no-op. Call before any stream-json output is emitted.
 */
export function installStreamJsonStdoutGuard(): void {
  if (resetGuard) {
    return
  }
  const originalWrite = process.stdout.write
  const write: typeof originalWrite = originalWrite.bind(process.stdout)
  const decoder = new StringDecoder('utf8')
  let buffer = ''

  process.stdout.write = function (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void,
  ): boolean {
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    const encoding =
      typeof chunk === 'string' && typeof encodingOrCb === 'string'
        ? encodingOrCb
        : undefined

    // A byte write can end in the middle of a UTF-8 character.
    buffer += typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
    let newlineIdx: number
    const lines: string[] = []
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      lines.push(buffer.slice(0, newlineIdx))
      buffer = buffer.slice(newlineIdx + 1)
    }

    const validLines = lines.map(isJsonLine)
    const callbackLineIndex = callback ? validLines.lastIndexOf(true) : -1
    let wrote = true
    for (const [index, line] of lines.entries()) {
      if (validLines[index]) {
        const lineCallback = index === callbackLineIndex ? callback : undefined
        if (encoding) {
          wrote = lineCallback
            ? write(line + '\n', encoding, lineCallback)
            : write(line + '\n', encoding)
        } else {
          wrote = lineCallback
            ? write(line + '\n', lineCallback)
            : write(line + '\n')
        }
      } else {
        process.stderr.write(`${STDOUT_GUARD_MARKER} ${line}\n`)
        logForDebugging(
          `streamJsonStdoutGuard diverted non-JSON stdout line: ${line.slice(0, 200)}`,
        )
      }
    }

    // When at least one line reached stdout, its final write owns the callback
    // so completion means the real stream has flushed all preceding lines.
    // A fully buffered/diverted write has no downstream callback to wait for.
    if (callback && callbackLineIndex === -1) {
      queueMicrotask(() => callback())
    }
    return wrote
  }

  const unregister = registerCleanup(async () => {
    restore()
    // Flush any partial line left in the buffer at shutdown. If it's a JSON
    // fragment it won't parse — divert it rather than drop it silently.
    buffer += decoder.end()
    if (buffer.length > 0) {
      if (isJsonLine(buffer)) {
        write(buffer + '\n')
      } else {
        process.stderr.write(`${STDOUT_GUARD_MARKER} ${buffer}\n`)
      }
    }
  })
  function restore() {
    unregister()
    process.stdout.write = originalWrite
    resetGuard = undefined
  }
  resetGuard = restore
}

/**
 * Testing-only reset. Restores the real stdout.write and clears the line
 * buffer so subsequent tests start from a clean slate.
 */
export function _resetStreamJsonStdoutGuardForTesting(): void {
  resetGuard?.()
}
