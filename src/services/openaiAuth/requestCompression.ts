import { registerEncodedRequestBody } from '../api/requestBodyAudit.js'
import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'

function hasArrayBuffer(body: Uint8Array): body is Uint8Array<ArrayBuffer> {
  return body.buffer instanceof ArrayBuffer
}

/** Called only after conversion to the fixed Codex OAuth endpoint. No network retries. */
export async function encodeOpenAIRequestBody(
  plainBody: string,
  headers: Headers,
  signal?: AbortSignal | null,
): Promise<string | Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted()
  // An explicit compatibility opt-out leaves the established plain JSON path.
  if (/^(0|false|off)$/i.test(readLegacyProductEnv('OPENAI_REQUEST_COMPRESSION') ?? '') ||
      headers.has('Content-Encoding') ||
      typeof Bun === 'undefined' || typeof Bun.zstdCompress !== 'function') {
    return plainBody
  }
  let body: Uint8Array<ArrayBuffer>
  try {
    const compressed = await Bun.zstdCompress(Buffer.from(plainBody), { level: 3 })
    body = hasArrayBuffer(compressed) ? compressed : new Uint8Array(compressed)
  } catch {
    // A local encoding failure occurs before submission; never replay a request
    // after the transport has been invoked, including HTTP encoding rejection.
    signal?.throwIfAborted()
    return plainBody
  }
  signal?.throwIfAborted()
  registerEncodedRequestBody(body, plainBody)
  headers.set('Content-Encoding', 'zstd')
  headers.delete('Content-Length')
  return body
}
