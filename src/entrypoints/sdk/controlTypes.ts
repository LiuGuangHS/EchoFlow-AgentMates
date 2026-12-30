import { z } from 'zod/v4'
import { normalizeControlMessageKeys } from '../../utils/controlMessageCompat.js'
import { lazySchema } from '../../utils/lazySchema.js'
import * as schemas from './controlSchemas.js'
import { SDKInputUsageSchema, SDKMessageSchema } from './coreSchemas.js'
import type { SDKUserMessage } from './coreTypes.js'

type FromSchema<T extends () => z.ZodType> = z.infer<ReturnType<T>>

export type StdinMessage =
  | Exclude<FromSchema<typeof schemas.StdinMessageSchema>, { type: 'user' }>
  | SDKUserMessage
export type StdoutMessage = FromSchema<typeof schemas.StdoutMessageSchema>
export type SDKPartialAssistantMessage = Extract<StdoutMessage, { type: 'stream_event' }>

// The CLI also replays older provider frames without full response metadata.
// Skip individual unknown blocks, preserving the text and tools around them.
const assistantOutput = lazySchema(() => z.object({
  // Older replies omit the ID. Keep malformed IDs distinct for response grouping.
  id: z.string().nullish().catch(null),
  content: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('tool_use'), name: z.string() }),
  ]).nullable().catch(null)),
}))

export function readAssistantOutput(value: unknown) {
  const parsed = assistantOutput().safeParse(value)
  if (!parsed.success) return undefined
  const { id, content } = parsed.data
  return { id, content: content.filter(block => block !== null) }
}

export type SDKControlRequest = FromSchema<typeof schemas.SDKControlRequestSchema>
export type SDKControlRequestInner = FromSchema<typeof schemas.SDKControlRequestInnerSchema>
export type SDKControlResponse = FromSchema<typeof schemas.SDKControlResponseSchema>
export type SDKControlCancelRequest = FromSchema<typeof schemas.SDKControlCancelRequestSchema>
export type SDKControlPermissionRequest = FromSchema<typeof schemas.SDKControlPermissionRequestSchema>
export type SDKControlInitializeRequest = FromSchema<typeof schemas.SDKControlInitializeRequestSchema>
export type SDKControlInitializeResponse = FromSchema<typeof schemas.SDKControlInitializeResponseSchema>
export type SDKControlMcpSetServersResponse = FromSchema<typeof schemas.SDKControlMcpSetServersResponseSchema>
export type SDKControlReloadPluginsResponse = FromSchema<typeof schemas.SDKControlReloadPluginsResponseSchema>

// The assistant mapper iterates blocks, even for plain text transcripts.
// The SDK envelope validator checks the resulting content and role below.
const assistantInput = lazySchema(() => z.looseObject({
  content: z.unknown().transform(content =>
    typeof content === 'string' ? [{ type: 'text', text: content }] : content,
  ),
  usage: SDKInputUsageSchema().optional(),
}))

// Only control frames use requestId as a legacy spelling of request_id.
// Provider traces and file_attachments must pass through untouched.
export function normalizeSDKInput(frame: unknown) {
  if (!frame || typeof frame !== 'object' || !('type' in frame)) return undefined
  if (frame.type === 'control_request' || frame.type === 'control_response' || frame.type === 'control_cancel_request') {
    normalizeControlMessageKeys(frame)
  }
  if (frame.type !== 'user' && frame.type !== 'assistant') return frame

  const turn = 'parent_tool_use_id' in frame ? frame : { ...frame, parent_tool_use_id: null }
  if (frame.type === 'assistant' && 'message' in frame) {
    const message = assistantInput().safeParse(frame.message)
    if (message.success) return { ...turn, message: message.data }
  }
  return turn
}

// These guards prove the wire envelope. They leave provider payloads opaque
// and retain extensions that a schema parse would otherwise strip.
export function isSDKMessage(value: unknown): value is FromSchema<typeof SDKMessageSchema> {
  return SDKMessageSchema().safeParse(value).success
}

export function isStdinMessage(value: unknown): value is FromSchema<typeof schemas.StdinMessageSchema> {
  return schemas.StdinMessageSchema().safeParse(value).success
}

export function isStdoutMessage(value: unknown): value is StdoutMessage {
  return schemas.StdoutMessageSchema().safeParse(value).success
}

// A newer peer still needs an unsupported-command reply. A malformed known
// command must never use this path to bypass its payload validation.
const futureControlRequestSchema = lazySchema(() => {
  const known = new Set<string>([
    ...schemas.SDKControlRequestInnerSchema().options,
    ...schemas.StdinOnlyControlRequestInnerSchema().options,
  ].map(option => option.shape.subtype.value))
  const subtype = z.string().regex(/\S/).refine(name => !known.has(name)).brand<'FutureControlSubtype'>()
  return schemas.SDKControlRequestSchema().extend({ request: z.object({ subtype }) })
})

export type FutureControlRequest = FromSchema<typeof futureControlRequestSchema>

export function isFutureControlRequest(value: unknown): value is FutureControlRequest {
  return futureControlRequestSchema().safeParse(value).success
}

// The bridge also replies to input-only commands that it cannot execute.
type ControlRequestEnvelope =
  | SDKControlRequest
  | FromSchema<typeof schemas.StdinOnlyControlRequestSchema>
  | FutureControlRequest

export function isSDKControlRequest(value: unknown): value is ControlRequestEnvelope {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'control_request' &&
    (schemas.SDKControlRequestSchema().safeParse(value).success ||
      schemas.StdinOnlyControlRequestSchema().safeParse(value).success ||
      isFutureControlRequest(value))
}

export function isSDKControlResponse(value: unknown): value is SDKControlResponse {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'control_response' && schemas.SDKControlResponseSchema().safeParse(value).success
}

// Viewers handle permission requests and cancellations. A peer waiting for a
// reply must also get an error if its identified command cannot be handled.
export function readPermissionControl(value: unknown):
  | { type: 'request'; requestId: string; request: SDKControlPermissionRequest }
  | { type: 'cancel'; requestId: string }
  | { type: 'error'; reply: SDKControlResponse }
  | undefined {
  const frame = normalizeSDKInput(value)
  if (frame?.type === 'control_cancel_request') {
    const cancel = schemas.SDKControlCancelRequestSchema().safeParse(frame)
    if (cancel.success) return { type: 'cancel', requestId: cancel.data.request_id }
    return
  }
  if (frame?.type !== 'control_request' || !('request_id' in frame) ||
      typeof frame.request_id !== 'string' || !frame.request_id.trim()) return
  const requestId = frame.request_id
  let error = 'Invalid control request'
  if (isSDKControlRequest(frame)) {
    if (!isFutureControlRequest(frame) && frame.request.subtype === 'can_use_tool') {
      return { type: 'request', requestId, request: frame.request }
    }
    error = `Unsupported control request subtype: ${frame.request.subtype}`
  }
  return {
    type: 'error',
    reply: { type: 'control_response', response: { subtype: 'error', request_id: requestId, error } },
  }
}
