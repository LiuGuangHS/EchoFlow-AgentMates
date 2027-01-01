import type {
  PermissionMode,
  ServerMessage,
  TokenUsage,
} from '../../../src/server/ws/events'
import type { PromptCommandMaterials, PromptCommandSelection } from '../../../src/shared/promptCommand'
import type { RuntimeConfig, RuntimeModes } from '../../../src/shared/runtimeModes'

export type { RuntimeConfig }
/** Wire types are imported as types only: no desktop/server runtime is bundled. */
export type {
  ClientMessage,
  PermissionMode,
  TokenUsage,
} from '../../../src/server/ws/events'

// Legacy hosts may snapshot only one approval category.
export type ServerEvent = Exclude<ServerMessage, { type: 'permission_requests_snapshot' | 'permission_request' }> | PermissionRequest | {
  type: 'permission_requests_snapshot'
  toolRequestIds?: string[]
  computerUseRequestIds?: string[]
  turnActive: boolean
}

export type Storage = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

/** Safe metadata only. Never put credentials or pairing secrets in this shape. */
export type Host = Readonly<{
  id: string
  name: string
  url: string
  auth: 'lan' | 'remote'
  /** Monotonic issue time of the last authenticated address notice, in milliseconds. */
  addressUpdatedAt?: number
  /**
   * The H5 page's own computer (never stored). The browser already loaded the
   * page from this origin, so its cookie or loopback authentication can be used
   * without going through the native access-token or device-pairing form.
   */
  page?: true
}>
export type Session = RuntimeModes & {
  id: string
  title: string
  archived?: boolean
  createdAt: string
  modifiedAt: string
  messageCount: number
  projectPath: string
  projectRoot?: string | null
  workDir: string | null
  workDirExists: boolean
  workspaceState?: 'available' | 'worktree_removed' | 'missing'
  agentProfile?: 'standard' | 'lean'
  permissionMode?: string
  runtimeProviderId?: string | null
  runtimeModelId?: string
  effortLevel?: string
}
export type CreateSessionInput = {
  requestId?: string
  /** Client routing flag. Recovery must never fall back to creating another session. */
  recoverOnly?: true
  workDir?: string
  permissionMode?: PermissionMode
  agentProfile?: 'standard' | 'lean'
  repository?: { branch?: string | null; worktree?: boolean }
}
export type HistoryEntry = {
  id: string
  sessionReferences?: { sessionId: string }[]
  selectedCommand?: PromptCommandSelection
  commandMaterials?: PromptCommandMaterials
  type: 'user' | 'assistant' | 'system' | 'tool_use' | 'tool_result'
  content: unknown
  timestamp: string
  toolUseResult?: unknown
  model?: string
  parentToolUseId?: string
  isSidechain?: boolean
}
export type HistoryPage = {
  messages: HistoryEntry[]
  taskNotifications?: unknown[]
  page?: {
    nextCursor: string | null
    previousCursor?: string | null
    hasMore: boolean
    historyComplete: boolean
    sourceVersion: string
    scannedBytes: number
    omittedOversizedEntries: number
    contentTruncated?: boolean
    /** 新电脑才给：从这一页末尾往后只读新增记录的游标。 */
    tailCursor?: string
    /** false：这次往后读到了页上限，后面还有新增记录。 */
    tailComplete?: boolean
  }
}
export type PairRequest = { id: string; claimSecret: string }
export type PairClaim =
  | { status: 'pending' | 'rejected' }
  | {
      status: 'approved'
      token: string
      tokenType: 'Bearer'
      deviceId: string
      expiresAt: number
    }
export type PermissionRequest = Extract<
  ServerMessage,
  { type: 'permission_request' }
> & { submitting?: boolean }
export type ComputerUsePermissionRequest = Extract<
  ServerMessage,
  { type: 'computer_use_permission_request' }
>
export type ChatItem = {
  id: string
  sessionReferences?: { sessionId: string }[]
  /** 命令参数里的引用只用于气泡和回放对账。编辑重发只认上面的结构化引用。 */
  commandHistory?: { displayText: string; sessionReferences: { sessionId: string }[] }
  /** Durable transcript record id; live stream ids must never be used for branch/rewind. */
  sourceMessageId?: string
  /** Exact text-only record for rewind verification, including command XML. Absent for mixed material. */
  editableText?: string
  /** Original prompt for a material rewind. Never send it as the edited body or use its paths for access. */
  materialEditContent?: string
  attachments?: import('../../../src/server/ws/events').AttachmentRef[]
  type: 'user' | 'assistant' | 'thinking' | 'tool' | 'system' | 'error'
  text: string
  timestamp?: string
  model?: string
  toolName?: string
  toolUseId?: string
  parentToolUseId?: string
  input?: unknown
  partialInput?: string
  result?: unknown
  isError?: boolean
  pending?: boolean
  delivery?: 'pending' | 'confirmed' | 'uncertain'
  /** AGY guide receipts are identified across devices, even when the text is identical. */
  guideId?: string
  /**
   * 本地已发出、还在等服务端回放的用户消息。回合可能先结束（pending 被清掉），
   * 回放随后才到；保留这个标记才能对上原来那条，而不是再追加一个重复气泡。
   */
  awaitingReplay?: boolean
  /** 本地回放绑定。null 表示首发仍在等本机回合号，undefined 沿用旧端的内容匹配。 */
  expectedReplayUuid?: string | null
  /** 旧电脑续传时确认已收到本条命令，允许无号回放按内容对账。 */
  legacyReplayAcknowledged?: boolean
  /** Agent 团队里发来这条消息的成员（只在成员页显示）。 */
  teammateFrom?: string
  /** 工具结果里的图片（读取截图等）。 */
  images?: ToolImage[]
}
/**
 * 工具结果里的一张图。电脑按引用给出地址，用到时才下载；
 * 不支持引用的旧版电脑仍会内联 base64，直接显示。
 */
export type ToolImage = {
  mimeType: string
  /** Markdown workspace image. Relative to the current session only. */
  workspacePath?: string
  /** 电脑上的读取地址（/api/sessions/:id/tool-images/... 或 /media-image?...）。 */
  url?: string
  /** 缓存分代键（如所属消息 id）：同名截图被覆盖后，下一条消息重新拉取。 */
  version?: string
  /** 旧版电脑内联的 base64。 */
  data?: string
  width?: number
  height?: number
}
/** 子 Agent 最近的一步工具调用（实时事件里能拿到的部分）。 */
export type SubagentStep = {
  toolUseId: string
  toolName: string
  input?: unknown
  /** 已收到结果。 */
  done: boolean
  isError?: boolean
}
/**
 * 子 Agent 的实时轨迹，由 WebSocket 事件累积：`agent_run_event`、带 parentToolUseId 的
 * 工具事件、`task_progress` 通知。只留最近几步，条数有上限，不会无限增长。
 */
export type SubagentLive = {
  steps: SubagentStep[]
  /** 读过的不同文件路径（有上限）。 */
  reads: string[]
  /** 电脑在 task_progress 里给出的工具调用总数，权威值。 */
  toolUses?: number
  finished?: boolean
}
export type ChatState = {
  sessionId: string
  items: ChatItem[]
  status:
    | 'idle'
    | 'thinking'
    | 'compacting'
    | 'tool_executing'
    | 'streaming'
    | 'permission_pending'
  turnActive: boolean
  connected: boolean
  configPending: boolean
  permissions: PermissionRequest[]
  computerUsePermissions: ComputerUsePermissionRequest[]
  backgroundTaskIds: string[]
  /** 子 Agent 实时轨迹，键见 core/subagentLive.ts；没有事件时不存在。 */
  subagents?: Record<string, SubagentLive>
  runtime?: RuntimeConfig
  /** The user's selection stays visible until this connection confirms the actual route. */
  requestedRuntime?: RuntimeConfig
  /** A server snapshot alone cannot supersede the restored session's provider. */
  runtimeSelected?: boolean
  /** In memory only. A new connection verifies the same account revision before rebinding. */
  runtimeEditRevision?: string
  runtimeOrdinaryProvider?: boolean
  recheckRuntime?: boolean
  permissionMode?: PermissionMode
  usage?: TokenUsage
  /** 每次回合结束都刷新上下文，即使引擎连续多轮没有提供单轮用量。 */
  usageRevision?: number
  error?: Omit<Extract<ServerMessage, { type: 'error' }>, 'type'>
  title?: string
  /** 电脑推来的团队方案变化（planId:revision:state）；变了就重新读取方案。 */
  teamPlanSignal?: string
  nextId: number
  activeTextId?: string
  activeThinkingId?: string
  activeToolId?: string
  parallelToolIds?: string[]
}
