import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { cloudErrorType } from './cloudErrors.js'
import { handleNativeModelRequest, type NativeModelBinding } from './handler.js'
import type { AnthropicRequest } from './transform/types.js'

// Allow only the text subset used by the native Messages client. In particular,
// a tool may also be declared inside a message or by a top-level MCP server.
const text = z.union([z.string(), z.array(z.strictObject({
  type: z.literal('text'),
  text: z.string(),
  cache_control: z.object({ type: z.literal('ephemeral'), ttl: z.enum(['5m', '1h']).optional() }).optional(),
}))])
const nativeRequest = z.strictObject({
  model: z.string(),
  messages: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), content: text })).min(1),
  system: text.optional(),
  max_tokens: z.number().int().positive(),
  stream: z.boolean().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  stop_sequences: z.array(z.string()).optional(),
  tools: z.array(z.never()).optional(),
  thinking: z.object({ type: z.enum(['disabled', 'enabled', 'adaptive']), budget_tokens: z.number().optional() }).optional(),
  output_config: z.object({ effort: z.string().optional() }).optional(),
})

function failure(status: number) {
  return Response.json({
    type: 'error', error: { type: cloudErrorType(status), message: 'Native model request failed (HTTP ' + status + ')' },
  }, { status })
}

// An upstream can echo authentication details in a JSON or SSE error, even
// after sending HTTP 200. Buffer incomplete lines across transport chunks.
function protectResponse(body: ReadableStream<Uint8Array>, key: string) {
  if (!key) return body
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ''
  const clean = (value: string) => encoder.encode(value.replaceAll(key, '[redacted]'))
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      const end = pending.lastIndexOf('\n') + 1
      if (end) {
        controller.enqueue(clean(pending.slice(0, end)))
        pending = pending.slice(end)
      }
    },
    flush(controller) {
      controller.enqueue(clean(pending + decoder.decode()))
    },
  }))
}

export function serveNativeModelRoute(binding: NativeModelBinding & { modelId: string }) {
  const apiKey = randomBytes(32).toString('hex')
  const sessionId = crypto.randomUUID()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    async fetch(req, listener) {
      const url = new URL(req.url)
      // The pinned SDK uses beta.messages.create, which adds ?beta=true.
      if (req.method !== 'POST' || url.pathname !== '/v1/messages' || (url.search && url.search !== '?beta=true')) {
        return failure(404)
      }
      if (req.headers.get('x-api-key') !== apiKey || req.headers.has('authorization')) return failure(401)
      if (binding.signal.aborted) return failure(410)
      const parsed = nativeRequest.safeParse(await req.json().catch(() => null))
      if (!parsed.success || parsed.data.model !== binding.modelId) return failure(400)
      listener.timeout(req, 0) // Use the provider's first-response and stream idle timeouts.
      const request = new Request(req.url, {
        method: 'POST',
        signal: req.signal,
        headers: { 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': sessionId },
      })
      const response = await handleNativeModelRequest(request, parsed.data as AnthropicRequest, binding)
      if (!response.ok || !response.body || binding.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        return failure(binding.signal.aborted ? 410 : response.ok ? 502 : response.status)
      }
      return new Response(protectResponse(response.body, binding.config.apiKey.trim()), {
        headers: { 'content-type': parsed.data.stream ? 'text/event-stream' : 'application/json' },
      })
    },
    error: () => failure(502),
  })
  server.unref()
  binding.signal.addEventListener('abort', () => { void server.stop(true) }, { once: true })
  return { baseURL: server.url.origin, apiKey }
}
