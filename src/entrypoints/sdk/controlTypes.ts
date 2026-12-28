import { z } from 'zod/v4'
import { lazySchema } from '../../utils/lazySchema.js'
import * as schemas from './controlSchemas.js'

type FromSchema<T extends () => z.ZodType> = z.infer<ReturnType<T>>

export type StdinMessage = FromSchema<typeof schemas.StdinMessageSchema>
export type StdoutMessage = FromSchema<typeof schemas.StdoutMessageSchema>
export type SDKPartialAssistantMessage = Extract<StdoutMessage, { type: 'stream_event' }>

export type SDKControlRequest = FromSchema<typeof schemas.SDKControlRequestSchema>
export type SDKControlRequestInner = FromSchema<typeof schemas.SDKControlRequestInnerSchema>
export type SDKControlResponse = FromSchema<typeof schemas.SDKControlResponseSchema>
export type SDKControlCancelRequest = FromSchema<typeof schemas.SDKControlCancelRequestSchema>
export type SDKControlPermissionRequest = FromSchema<typeof schemas.SDKControlPermissionRequestSchema>
export type SDKControlInitializeRequest = FromSchema<typeof schemas.SDKControlInitializeRequestSchema>
export type SDKControlInitializeResponse = FromSchema<typeof schemas.SDKControlInitializeResponseSchema>
export type SDKControlMcpSetServersResponse = FromSchema<typeof schemas.SDKControlMcpSetServersResponseSchema>
export type SDKControlReloadPluginsResponse = FromSchema<typeof schemas.SDKControlReloadPluginsResponseSchema>

// The bridge needs a request ID even for newer commands so it can reply
// with an explicit unsupported-command error. Keep the original wire payload.
const requestEnvelope = lazySchema(() => {
  const request = schemas.SDKControlRequestInnerSchema()
  const known = new Set<string>(request.options.map(option => option.shape.subtype.value))
  const future = z.object({ subtype: z.string().regex(/\S/).refine(name => !known.has(name)) })
  return schemas.SDKControlRequestSchema().extend({ request: request.or(future) })
})

export function isSDKControlRequest(value: unknown): value is SDKControlRequest {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'control_request' && requestEnvelope().safeParse(value).success
}

export function isSDKControlResponse(value: unknown): value is SDKControlResponse {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === 'control_response' && schemas.SDKControlResponseSchema().safeParse(value).success
}
