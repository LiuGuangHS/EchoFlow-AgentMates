import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ShapeOutput, ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { TranscriptMessage } from '../../types/logs.js'
import type { ListSessionsOptions } from '../../utils/listSessionsImpl.js'
import type { SDKControlInitializeRequest, SDKControlPermissionRequest } from './controlTypes.js'
import type {
  McpSdkServerConfig,
  McpServerConfigForProcessTransport,
  McpServerStatus,
  McpSetServersResult,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKSessionInfo,
  SDKUserMessage,
} from './coreTypes.js'

export type AnyZodRawShape = ZodRawShapeCompat
export type InferShape<Schema extends AnyZodRawShape> = ShapeOutput<Schema>

export type SdkMcpToolDefinition<Schema extends AnyZodRawShape> = {
  name: string
  description: string
  inputSchema: Schema
  handler: (args: InferShape<Schema>, extra: unknown) => Promise<CallToolResult>
  annotations?: ToolAnnotations
  searchHint?: string
  alwaysLoad?: boolean
}

export type McpSdkServerConfigWithInstance = McpSdkServerConfig & { instance: McpServer }
export type McpServerConfig =
  | Exclude<McpServerConfigForProcessTransport, McpSdkServerConfig>
  | McpSdkServerConfigWithInstance

export type CanUseTool = (
  toolName: string,
  input: SDKControlPermissionRequest['input'],
  options: {
    signal: AbortSignal
    toolUseID: string
    suggestions?: SDKControlPermissionRequest['permission_suggestions']
    blockedPath?: string
    title?: string
    agentID?: string
  },
) => Promise<PermissionResult>

export type Options = Pick<
  SDKControlInitializeRequest,
  'agents' | 'systemPrompt' | 'promptSuggestions'
> & {
  abortController?: AbortController
  canUseTool?: CanUseTool
  cwd?: string
  env?: Record<string, string | undefined>
  includePartialMessages?: boolean
  maxBudgetUsd?: number
  maxTurns?: number
  mcpServers?: Record<string, McpServerConfig>
  model?: string
  pathToClaudeCodeExecutable?: string
  permissionMode?: PermissionMode
  resume?: string
  sessionId?: string
}

export interface Query extends AsyncGenerator<SDKMessage, void, unknown> {
  interrupt(): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  setModel(model?: string): Promise<void>
  mcpServerStatus(): Promise<McpServerStatus[]>
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>
}

/** @internal */
export type InternalOptions = Options & Pick<SDKControlInitializeRequest, 'agentProgressSummaries'>

/** @internal */
export interface InternalQuery extends Query {
  enableRemoteControl(): Promise<{
    session_url: string
    connect_url: string
    environment_id: string
  }>
}

export type SDKSessionOptions = Pick<
  Options,
  'cwd' | 'env' | 'canUseTool' | 'permissionMode' | 'mcpServers' | 'pathToClaudeCodeExecutable'
> & { model: string }

export interface SDKSession {
  readonly sessionId: string
  send(message: string | SDKUserMessage): Promise<void>
  stream(): AsyncGenerator<SDKMessage, void, unknown>
  close(): void
}

export type { ListSessionsOptions }
export type GetSessionInfoOptions = Pick<ListSessionsOptions, 'dir'>
export type SessionMutationOptions = Pick<ListSessionsOptions, 'dir'>
export type GetSessionMessagesOptions = Pick<ListSessionsOptions, 'dir' | 'limit' | 'offset'> & {
  includeSystemMessages?: boolean
}
export type SessionMessage = Extract<TranscriptMessage, { type: 'user' | 'assistant' | 'system' }>
export type ForkSessionOptions = SessionMutationOptions & {
  upToMessageId?: string
  title?: string
}
export type ForkSessionResult = Pick<SDKSessionInfo, 'sessionId'>

/**
 * List sessions with metadata.
 *
 * When `dir` is provided, returns sessions for that project directory
 * and its git worktrees. When omitted, returns sessions across all
 * projects.
 *
 * Use `limit` and `offset` for pagination.
 *
 * @example
 * ```typescript
 * // List sessions for a specific project
 * const sessions = await listSessions({ dir: '/path/to/project' })
 *
 * // Paginate
 * const page1 = await listSessions({ limit: 50 })
 * const page2 = await listSessions({ limit: 50, offset: 50 })
 * ```
 */
export async function listSessions(
  options?: ListSessionsOptions,
): Promise<SDKSessionInfo[]> {
  const { listSessionsImpl } = await import('../../utils/listSessionsImpl.js')
  return listSessionsImpl(options)
}

/**
 * Reads metadata only for the requested ID. Across projects, use the newest
 * valid copy, matching the entry returned by `listSessions`.
 * Returns undefined if the session file is not found, is a sidechain session,
 * or has no extractable summary.
 *
 * @param sessionId - UUID of the session
 * @param options - `{ dir?: string }` project path; omit to search all project directories
 */
export async function getSessionInfo(
  sessionId: string,
  options?: GetSessionInfoOptions,
): Promise<SDKSessionInfo | undefined> {
  const { getSessionInfoImpl } = await import('../../utils/listSessionsImpl.js')
  return getSessionInfoImpl(sessionId, options?.dir)
}
