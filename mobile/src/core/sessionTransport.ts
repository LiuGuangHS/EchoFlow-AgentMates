import { readRuntimeModes, sameRuntimeModes } from '../../../src/shared/runtimeModes'
import { ApiError, type ApiClient } from './client'
import { ApprovalHandoff, approvalKey, selectToolApproval, type ApprovalSubmission } from './approvalHandoff'
import { buildSocketOptions } from './connection'
import { validateEncodedMessageSize } from './chatComposer'
import { displayedSessionReferences } from './commandHistory'
import { resumeAction } from './resume'
import { runtimeMatches } from './chatActions'
import { runtimeAllows, runtimeTarget } from './chatRuntime'
import { preserveRuntimeProvider } from './runtimeCatalog'
import {
  CommandOutbox,
  MAX_COMMAND_RESENDS,
  newStreamId,
  readStreamFrame,
  STREAM_ACK_EVERY,
  streamSocketUrl,
  type StreamAttached,
} from './resumableStream'
import {
  appendFollowPage,
  appendPendingUserMessage,
  canIdentifyCliInput,
  chatReducer,
  createChatState,
  isCliInputRefusal,
  matchesInputReplay,
  mergeHistoryPages,
  sameReferences,
  normalizeHistory,
  parseServerEvent,
  replaysStoredCommand,
  stitchLatestPage,
  type ChatState,
} from './chat'
import type {
  ChatItem,
  ClientMessage,
  HistoryPage,
  RuntimeConfig,
  ServerEvent,
} from './types'

export type ConnectionState =
  | 'connecting'
  | 'syncing'
  | 'ready'
  /** 断线后带着已看到的帧号接回原来的流，不读历史。 */
  | 'resuming'
  | 'reconnecting'
  | 'offline'
  | 'pairing_required'
/** 翻更早历史的结果：界面据此区分加载成功、到底、正在翻和暂时不可用。 */
export type LoadOlderResult = 'loaded' | 'busy' | 'unavailable' | 'end'
type RuntimeGuide = { runId: string; guideId: string; onRejected(): void }
/** Keep the original source in memory until the input is acknowledged or returned to drafts. */
export type PairedInputSource = {
  id: string | null | undefined
  implicit: boolean
  /** Keep the summary guard when the live provider differs. */
  savedId?: string
  runtime?: RuntimeConfig
  configVersion?: number
  editRevision?: string
  epoch?: number
  syncEpoch?: number
}
type CliInput = {
  // A slash command only has a stream sequence for local recovery, never a CLI admission id.
  clientMessageId?: string
  item: ChatItem
  cseq?: number
  pairedProvider?: PairedInputSource
  steering: boolean
  announced?: boolean
  onRejected(): void
}
let inputSequence = 0
export type SocketLike = {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason?: string }) => void) | null
  onerror: (() => void) | null
}
export type SocketFactory = (options: {
  url: string
  headers?: Record<string, string>
}) => SocketLike
export type TransportTimers = {
  set(callback: () => void, delay: number): unknown
  clear(handle: unknown): void
}
/** 这段会话上次读到的历史（含往前翻过的页）。进页面先显示它，再和电脑对齐。 */
export type HistoryStore = {
  read(): HistoryPage | undefined
  write(page: HistoryPage): void
}
export type SessionTransportOptions = {
  client: Pick<ApiClient, 'host' | 'history' | 'verify'>
  credential: string
  sessionId: string
  platform: 'native' | 'web'
  socketFactory: SocketFactory
  onState(state: ChatState): void
  onConnection(state: ConnectionState): void
  onStreamMoved?(): void
  /** Check the original directory row once before replaying an unacknowledged command. */
  checkReplayProvider?(
    id: string | undefined, signal: AbortSignal, editRevision?: string, savedId?: string,
  ): Promise<string | null | undefined>
  onError(error: Error): void
  timers?: TransportTimers
  history?: HistoryStore
  /** 和 `resume(hiddenAt)` 用同一个时钟；默认 Date.now。 */
  clock?: () => number
  /** 连接没就绪时占住，让不急的请求先让路（见 foregroundGate）。 */
  gate?: { hold(): () => void }
  /** 提供时启用可续传的流（见 resumableStream.ts）；每条新流调用一次。 */
  newStreamId?: () => string
}
/** 最新一页和已加载的历史之间隔着几页以内时补齐，超过就只留最新一页。 */
const BRIDGE_PAGES = 3
/**
 * 同步阶段往回补页的总时长。补不上就先用最新一页进入就绪，更早的内容翻页时再取；
 * 否则一页大的历史就能把 20 秒的同步时限耗光，变成反复重连。
 */
const SYNC_BRIDGE_BUDGET_MS = 8000
/** 按游标记住的旧页：对账重试、重新同步时不再重复下载同一页。 */
const OLDER_PAGE_MEMO = 16
/** 从末尾往后读新增记录最多读几页；还没读到尾就改读最新一页。 */
const FOLLOW_PAGES = 3
/** 新连接从创建到握手完成的时限（经公网隧道要过 TLS 和升级）。 */
const SOCKET_OPEN_TIMEOUT_MS = 12000
/** 握手完成后和电脑对齐（快照 + 历史）的时限。 */
const SYNC_TIMEOUT_MS = 15000
const HEARTBEAT_MS = 15000
/** 心跳计时器晚到这么多，说明进程被挂起过（iOS 后台），没等到 pong 不能算连接已死。 */
const HEARTBEAT_LATE_MS = 5000
/** 回到前台时的探活时限：这段时间内等到这次探活的 pong，原连接就继续用。 */
export const RESUME_PROBE_TIMEOUT_MS = 2500
/** 换路时新连接从创建到被电脑接上的时限；到点没接上就继续用旧连接。 */
const MIGRATION_TIMEOUT_MS = SOCKET_OPEN_TIMEOUT_MS
/** 两次鉴权探测的最短间隔：连着断几次时，不在慢隧道上反复问。 */
const AUTH_PROBE_INTERVAL_MS = 30_000
/** 电脑用它关掉被同一条流的新连接顶替的旧连接（见 resumableStreams.ts）。 */
const STREAM_SUPERSEDED = 4000

const defaultTimers: TransportTimers = {
  set: (callback, delay) => setTimeout(callback, delay),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** A host-bound controller. It never retries a user command after a disconnect. */
export class SessionTransport {
  state: ChatState
  historyPage?: HistoryPage
  connection: ConnectionState = 'offline'
  #options: SessionTransportOptions
  #timers: TransportTimers
  #socket?: SocketLike
  #started = false
  #paused = false
  #disposed = false
  #pairingRequired = false
  #generation = 0
  #turnEpoch = 0
  #historyEpoch = 0
  #retries = 0
  #historyReady = false
  #connectedSeen = false
  #runtimeRequestIds = false
  #sessionSnapshotSeen = false
  #toolPermissionSnapshotSeen = false
  #computerUsePermissionSnapshotSeen = false
  readonly #approvals: ApprovalHandoff
  #buffer: ServerEvent[] = []
  // Keep the chosen route through delayed corrections. Confirmation belongs to one socket.
  #runtimeSelection?: { config: RuntimeConfig; requestId?: string; confirmed: boolean }
  #runtimeVersion?: number
  #pendingConfig?: Extract<
    ClientMessage,
    { type: 'set_runtime_config' | 'set_permission_mode' | 'set_antigravity_config' }
  >
  #pendingBaseIds = new Set<string>()
  #guide?: RuntimeGuide
  #cliInput?: CliInput
  #turnBaseItems = new Map<string, ChatItem>()
  #preSubscribeHistory?: HistoryPage
  /** 订阅前那次读取已经接在已加载的历史后面（往后读），不用再拼接。 */
  #preSubscribeJoined = false
  #hydrating = false
  #priorLiveIds = new Set<string>()
  #initialOverlap?: { suffix: ChatItem[]; commandReplay: boolean }
  #awaitingPong = false
  #paginationPending = false
  #attemptStartedAt?: number
  #authProbing = false
  #releaseGate?: () => void
  /** 当前的续传流。epoch 是电脑接上它时给的；synced 表示它已和电脑对齐过，可以续。 */
  #stream?: {
    id: string
    epoch?: string
    synced: boolean
    lastSeq: number
    ackedSeq: number
    /** 续传接上后，补发到这一帧为止；之后才重发还没执行的命令。 */
    replay?: {
      until: number
      cack: number
      checkingApprovals: boolean
      inputCheck?: AbortController
      inputAllowed?: boolean
    }
    failedApproval?: ApprovalSubmission
  }
  #streamsUnsupported = false
  #outbox = new CommandOutbox()
  /** 首发只发一次。续传时用命令编号核对接收，用本地消息 id 核对迟到的回放。 */
  #firstTask?: { cseq?: number; id: string }
  /** 这次建连是接回原来的流。 */
  #resuming = false
  /** 这个套接字请求了续传，还没收到 stream_attached。 */
  #awaitingAttach = false
  /** 正在换到更好的路上：新连接还没被电脑接上，旧连接照常收发。ack 是新连接请求续传时带的帧号。 */
  #migration?: { socket: SocketLike; ack: number; timer?: unknown }
  /** 更好的路在没就绪时出现：就绪时用的若还是之前建的连接，就再换一次。 */
  #migrateWanted = false
  /** 下一次对齐整页重读最新历史，不沿已加载的末尾往后读（用户点了「重新同步」）。 */
  #fullResync = false
  #syncEpoch = 0
  #failures = 0
  /** 这条连接上发出、还没等到 pong 的 ping。pong 按顺序回来。 */
  #pingsInFlight = 0
  /** 回前台探活还要等几个 pong：轮到它自己那一个才算数。 */
  #probePongs = 0
  #authProbedAt?: number
  #reconnectTimer?: unknown
  #probeTimer?: unknown
  #heartbeatTimer?: unknown
  #syncTimer?: unknown
  #refreshTimer?: unknown
  #configTimer?: unknown
  #requests = new Set<AbortController>()
  #olderPages = new Map<string, HistoryPage>()

  constructor(options: SessionTransportOptions) {
    this.#options = { ...options }
    this.#timers = options.timers ?? defaultTimers
    this.state = createChatState(options.sessionId)
    if (options.newStreamId) this.#stream = this.#freshStream()
    this.#approvals = new ApprovalHandoff(options.client.host.id, options.sessionId)
  }

  start(paused = false) {
    if (this.#started || this.#disposed) return
    this.#started = true
    this.#paused = paused
    const cached = this.#options.history?.read()
    if (cached) {
      this.historyPage = cached
      this.#publish({ ...this.state, items: normalizeHistory(cached.messages) })
    }
    if (!paused) this.#connect(false)
  }

  pause() {
    if (!this.#started || this.#disposed || this.#paused || this.#pairingRequired) return
    this.#paused = true
    this.#generation++
    this.#cleanup()
    this.#publish({ ...this.state, connected: false })
    this.#setConnection('offline')
  }

  get requiresRuntimeRequestId() {
    return !!this.#runtimeSelection?.requestId
  }

  get runtimeConfirmed() {
    return this.#runtimeSelection?.confirmed === true
  }

  get runtimeVersion() {
    return this.#runtimeVersion
  }

  get legacyPair() {
    return !this.#runtimeRequestIds
  }

  /** 完成真正对齐（读过历史）的次数；续传、换路接回不算。依赖会话内容的周边数据据此重读。 */
  get syncEpoch() {
    return this.#syncEpoch
  }

  /** 连着失败的建连次数，就绪后清零。从就绪掉线本身不算。 */
  get failures() {
    return this.#failures
  }

  dispose() {
    if (this.#disposed) return
    // 离开会话：告诉电脑不用再为这条流保留，会话连接照常结束。
    this.#endStream()
    this.#disposed = true
    this.#generation++
    this.#cleanup()
    this.#approvals.dispose()
    this.connection = 'offline'
    this.#holdGate(false)
  }

  /**
   * 用户点「重试」「重新同步」：换一条新流、整页重读最新历史，不续传——用户要的是和电脑
   * 重新对齐，续传只会补发帧、不读历史。回到前台请用 `resume`。
   */
  reconnect() {
    if (!this.#started || this.#disposed || this.#paused || this.#pairingRequired) return
    this.#endStream()
    if (this.#stream) {
      this.#stream = this.#freshStream()
      this.#outbox.clear()
    }
    this.#fullResync = true
    this.#connect(true)
  }

  /**
   * 回到前台或网络变化时调用。连接看起来还开着就先探活，不拆掉还能用的连接；
   * 正在建连的不打断；在等退避的立即重试。`hiddenAt` 是切到后台的时刻（同一时钟）。
   */
  resume(hiddenAt?: number, networkChanged = false) {
    if (!this.#started || this.#disposed || this.#pairingRequired) return
    if (networkChanged && this.#paused) return
    this.#paused = false
    if (networkChanged && this.connection !== 'ready') {
      this.#connect(true)
      return
    }
    const action = resumeAction({
      connection: this.connection,
      socketOpen: this.#socket?.readyState === 1,
      backoffPending: this.#reconnectTimer !== undefined,
      attemptStartedAt: this.#attemptStartedAt,
      hiddenAt,
      now: this.#now(),
    })
    if (action === 'probe') this.#probe()
    else if (action !== 'none') this.#connect(true)
  }

  /**
   * 有了更好的路（直连打通了）：带着已看到的帧号在新路上接回同一条流，不读历史、不重开会话。
   * 先建后断：新连接被电脑接上之前，旧连接照常收发；新路失败就继续用旧的。
   * 还没就绪时先记下，就绪后若用的还是之前建的连接再换（之后新建的连接本来就走新路）。
   */
  migrate() {
    if (!this.#started || this.#paused || this.#disposed || this.#pairingRequired || this.#streamsUnsupported) return
    if (!this.#beginMigration()) this.#migrateWanted = true
  }

  /** PATCH rename does not broadcast an event; apply its confirmed result to the live state. */
  confirmTitle(title: string) {
    if (this.#disposed || !title.trim()) return
    this.#publish({ ...this.state, title: title.trim() })
  }

  invalidateRuntime(config: RuntimeConfig) {
    if (this.#disposed) return
    if (this.#pendingConfig?.type === 'set_runtime_config') this.#clearConfigPending()
    if (this.#runtimeSelection) this.#runtimeSelection.confirmed = false
    const error = new ApiError('所选服务商或模型已变更，请重新选择后再发送。', 409, 'RUNTIME_CONFIG_INVALID')
    this.#publish({
      ...this.state, requestedRuntime: config, recheckRuntime: false,
      error: { message: error.message, code: error.code! },
    })
    this.#options.onError(error)
  }

  #unconfirmedAccountInput() {
    if (!this.requiresRuntimeRequestId) return
    const last = this.state.items.findLast(item => item.type === 'user')
    return last?.delivery === 'uncertain' ? last : undefined
  }

  matchesInputSource(source: PairedInputSource, resumed: boolean) {
    if (resumed && (source.id === undefined || (this.#runtimeRequestIds && source.configVersion === undefined))) return false
    // Config versions are comparable only inside the stream that issued them.
    if (source.syncEpoch !== undefined && source.syncEpoch !== this.#syncEpoch) return false
    if (source.configVersion !== this.#runtimeVersion) return false
    // A legacy summary may be the only runtime until a peer changes the model.
    const live = this.state.runtime
    if (!live) return !this.state.antigravity
    if (live.providerId !== source.id) return false
    return !source.runtime || source.runtime === live || runtimeMatches(live, source.runtime, true)
  }

  #canSendInput(automatic = false, pairedProvider?: PairedInputSource) {
    if (this.state.requestedRuntime || (pairedProvider && !this.matchesInputSource(pairedProvider, false))) return false
    if (automatic && this.#unconfirmedAccountInput()) return false
    const selection = this.#runtimeSelection
    if (!selection || selection.confirmed) return true
    if (selection.requestId) return false
    // Only queued input can use a matching resumed source. First delivery needs this socket's own receipt.
    if (!automatic) return true
    if (!pairedProvider || pairedProvider.id !== selection.config.providerId) return false
    const verified = pairedProvider.configVersion !== undefined || (this.legacyPair && this.state.runtimeOrdinaryProvider)
    return !!verified && runtimeMatches(this.state.runtime, selection.config)
  }

  send(message: ClientMessage, options?: {
    firstTask?: boolean
    manualFirst?: boolean
    automatic?: boolean
    pairedProvider?: PairedInputSource
    ordinaryProvider?: boolean
    editRevision?: string
    onRejected?(): void
  }): boolean {
    if (
      this.#disposed ||
      this.connection !== 'ready' ||
      this.#socket?.readyState !== 1 ||
      this.#replaying()
    )
      return false
    if (message.type === 'stop_generation') {
      const { stopTurnId, sessionId, turnActive } = this.state
      if (message.target) {
        if (message.target.team && !this.state.teamStopApproval) return false
        if (message.target.sessionId !== sessionId || message.target.turnId !== stopTurnId ||
            (stopTurnId === null && (turnActive || !message.target.team))) return false
      } else if (stopTurnId !== undefined) return false
    }
    if (options?.firstTask && (this.#firstTask || this.state.items.some(item => item.type === 'user')))
      return false
    const pending =
      this.state.permissions.length > 0 ||
      this.state.computerUsePermissions.length > 0 ||
      this.state.items.some((item) => item.type === 'user' && item.pending)
    if (
      message.type === 'set_runtime_config' &&
      (this.state.turnActive || pending || this.state.configPending ||
        (message.providerId !== null && (typeof message.providerId !== 'string' || !message.providerId.trim())))
    )
      return false
    if (!runtimeAllows(this.state.antigravity, message)) return false
    if ((message.type === 'set_permission_mode' || message.type === 'set_antigravity_config') && this.state.configPending)
      return false
    if (
      message.type === 'user_message' &&
      (message.guideId !== undefined ||
        this.state.turnActive ||
        pending ||
        this.state.configPending ||
        !this.#canSendInput(options?.firstTask || options?.automatic, options?.automatic ? options.pairedProvider : undefined) ||
        (!message.content.trim() && !message.attachments?.length))
    )
      return false
    if (!this.#approvals.canSend(this.state, message)) return false
    const input = message.type === 'user_message' ? this.#identifyInput(message, options?.onRejected) : undefined
    // Assign once before encoding so a stream replay keeps the same submission ID.
    const identified = this.state.inputAttemptIds &&
      (message.type === 'permission_response' || message.type === 'computer_use_permission_response')
      ? { ...message, inputAttemptId: this.#newInputId() }
      : input || message
    const config = message.type === 'set_runtime_config' ? {
      providerId: message.providerId,
      modelId: message.modelId,
      ...(message.effortLevel !== undefined && { effortLevel: message.effortLevel }),
      ...readRuntimeModes(message),
    } : undefined
    const runtimeRequestId = config && preserveRuntimeProvider(config.providerId, options?.ordinaryProvider)
      ? this.#newInputId() : undefined
    const frame: ClientMessage = config ? {
      type: 'set_runtime_config',
      ...config,
      ...(runtimeRequestId && { preserveProvider: true, runtimeRequestId, editRevision: options?.editRevision }),
    } : identified
    const encoded = this.#encode(frame)
    if (!encoded) return false
    const submission = this.#approvals.submitted(identified, encoded.cseq)
    try {
      this.#socket.send(encoded.text)
      // A replay could stop a replacement turn or override a later model selection.
      if (encoded.cseq !== undefined &&
          (message.type === 'stop_generation' || message.type === 'set_runtime_config'))
        this.#outbox.drop(encoded.cseq)
      if (
        message.type === 'set_runtime_config' ||
        message.type === 'set_antigravity_config' ||
        message.type === 'set_permission_mode'
      ) {
        this.#pendingConfig = frame.type === 'set_runtime_config' ? frame : message
        if (config) this.#runtimeSelection = { config, requestId: runtimeRequestId, confirmed: false }
        this.#publish({
          ...this.state,
          configPending: true,
          ...(config && {
            requestedRuntime: config, recheckRuntime: false,
            runtimeEditRevision: options?.editRevision,
            runtimeOrdinaryProvider: runtimeRequestId ? false : options?.ordinaryProvider,
          }),
        })
        this.#configTimer = this.#timers.set(() => {
          this.#pendingConfig = undefined
          const error = new ApiError(
            '电脑尚未确认配置，请重新选择后重试',
            0,
            'CONFIG_TIMEOUT'
          )
          this.#publish({
            ...this.state,
            configPending: false,
            error: { message: error.message, code: error.code! },
          })
          this.#options.onError(error)
        }, 10000)
      }
      if (message.type === 'user_message') {
        if (!this.#runtimeSelection?.requestId) this.#runtimeSelection = undefined
        this.#captureTurnBaseline()
        this.#initialOverlap = undefined
        this.#pendingBaseIds = new Set(this.state.items.map((item) => item.id))
        this.#turnEpoch++
        let next = appendPendingUserMessage(this.state, message.content, message.attachments, message.sessionReferences)
        const pairedProvider = options?.pairedProvider
        if (options?.onRejected && (input || pairedProvider)) this.#cliInput = {
          clientMessageId: input?.clientMessageId, item: next.items.at(-1)!,
          cseq: encoded.cseq, pairedProvider, steering: false, onRejected: options.onRejected,
        }
        // A user-confirmed retry can follow existing history, but still goes out only once.
        if (options?.firstTask || (options?.manualFirst && input))
          next = this.#trackFirstTask(next, encoded.cseq)
        this.#publish({
          ...next,
          status: 'thinking',
          stopTurnId: this.state.stopTurnId === undefined ? undefined : null,
          turnActive: true,
        })
      }
      return true
    } catch {
      if (submission && this.#stream && encoded.cseq !== undefined) this.#stream.failedApproval = submission
      this.#unsent(encoded)
      return false
    }
  }

  /**
   * 把一条消息立即送进正在运行的一轮（桌面端的「引导」）。
   * 和 `send` 不同，这里允许 turnActive；但模型被决定卡住、配置还没确认、
   * 上一条用户消息还没被电脑确认，或连接没就绪时不发。最后一条很关键：
   * 服务端收到新消息会替换当前 activeTurn，若上一条还在写 SDK 之前，
   * 它会被静默丢掉，客户端却只看到一条已发送的乐观消息。
   */
  steer(
    message: ClientMessage, guide?: RuntimeGuide, onRejected?: () => void,
    manualFirst = false, pairedProvider?: PairedInputSource,
  ): boolean {
    if (message.type !== 'user_message' || message.guideId !== undefined) return false
    if (guide) {
      if (this.state.antigravity?.state !== 'active' || this.state.runtimeUsage?.runId !== guide.runId ||
          !/^[\w-]{1,128}$/.test(guide.guideId) || !runtimeAllows(this.state.antigravity, message) ||
          this.state.items.some(item => item.guideId === guide.guideId)) return false
    } else if (this.state.antigravity) return false
    if (
      this.#disposed ||
      this.connection !== 'ready' ||
      this.#socket?.readyState !== 1 ||
      this.#replaying()
    )
      return false
    const waitingForDecision =
      this.state.permissions.length > 0 ||
      this.state.computerUsePermissions.length > 0
    const pendingUser = this.state.items.some(
      (item) => item.type === 'user' && item.pending
    )
    if (
      !this.state.turnActive ||
      pendingUser ||
      waitingForDecision ||
      this.state.configPending ||
      !this.#canSendInput() ||
      (!message.content.trim() && !message.attachments?.length)
    )
      return false
    const input = guide ? undefined : this.#identifyInput(message, onRejected)
    const encoded = this.#encode(guide ? { ...message, guideId: guide.guideId } : input || message)
    if (!encoded) return false
    try {
      this.#socket.send(encoded.text)
      if (!this.#runtimeSelection?.requestId) this.#runtimeSelection = undefined
      this.#guide = guide
      this.#pendingBaseIds = new Set(this.state.items.map(item => item.id))
      // 先显示在消息流里；服务端回放同一段文字时会按 pending 匹配并确认，
      // 不会出现两条一样的消息。
      const next = appendPendingUserMessage(this.state, message.content, message.attachments, message.sessionReferences, guide?.guideId)
      if (onRejected && (input || pairedProvider)) this.#cliInput = {
        clientMessageId: input?.clientMessageId, item: next.items.at(-1)!,
        cseq: encoded.cseq, pairedProvider, steering: true, onRejected,
      }
      this.#publish(manualFirst && input ? this.#trackFirstTask(next, encoded.cseq) : next)
      return true
    } catch {
      this.#unsent(encoded)
      return false
    }
  }

  /**
   * 往更早翻历史。默认一次翻一页；`pages` 可以在一轮里连续翻多页，
   * 让「加载更早的消息」一次给出更多内容。
   * 返回结果让界面能区分「真的加载了」「没连上」「已经在翻」「到底了」，
   * 不会出现点了没反应又没有任何提示的情况。
   */
  async loadOlder(pages = 1): Promise<LoadOlderResult> {
    if (this.#disposed || this.#paused || !this.#historyReady) return 'unavailable'
    if (this.#paginationPending) return 'busy'
    let current = this.historyPage
    let cursor: string | null = current?.page?.nextCursor ?? null
    if (!current || !cursor) return 'end'
    this.#paginationPending = true
    const generation = this.#generation
    const historyEpoch = this.#historyEpoch
    const controller = this.#requestController()
    const limit = Math.max(1, Math.min(10, Math.trunc(pages) || 1))
    let loaded = false
    try {
      for (let page = 0; page < limit; page++) {
        if (!cursor) break
        const older = await this.#options.client.history(
          this.#options.sessionId,
          cursor,
          { signal: controller.signal }
        )
        if (!this.#valid(generation) || historyEpoch !== this.#historyEpoch)
          return loaded ? 'loaded' : 'unavailable'
        if (older.page?.nextCursor === cursor)
          throw new ApiError(
            '历史分页没有推进，请重新加载',
            409,
            'HISTORY_PAGE_STALE'
          )
        const merged = mergeHistoryPages(current, older)
        this.#setHistory(merged)
        this.#publish({
          ...this.state,
          items: this.#historyItems(merged, true),
        })
        current = merged
        cursor = merged.page?.nextCursor ?? null
        loaded = true
      }
      return loaded ? 'loaded' : 'end'
    } catch (error) {
      if (!this.#valid(generation) || controller.signal.aborted)
        return loaded ? 'loaded' : 'unavailable'
      if (this.#isUnauthorized(error)) {
        this.#requirePairing()
        return loaded ? 'loaded' : 'unavailable'
      }
      if (
        (error instanceof ApiError &&
          (error.code === 'HISTORY_PAGE_STALE' ||
            error.code === 'HISTORY_CHANGED')) ||
        (error instanceof Error && error.message === 'HISTORY_PAGE_STALE')
      ) {
        this.#options.onError(
          new ApiError(
            '会话历史已更新，正在重新加载',
            409,
            'HISTORY_PAGE_STALE'
          )
        )
        await this.#reloadHistory(generation)
        // 已经用最新一页恢复，不再让界面提示“没连上”。
        return 'loaded'
      } else this.#report(error)
      return loaded ? 'loaded' : 'unavailable'
    } finally {
      this.#requests.delete(controller)
      this.#paginationPending = false
    }
  }

  #connect(reconnecting: boolean) {
    if (this.#paused || this.#disposed || this.#pairingRequired) return
    this.#generation++
    const generation = this.#generation
    this.#cleanup()
    this.#attemptStartedAt = this.#now()
    // 已和电脑对齐过的流：带着看到的帧号直接接回去，不读历史、不重开会话。
    this.#resuming =
      !this.#streamsUnsupported && !!this.#stream?.epoch && this.#stream.synced
    if (this.#resuming) {
      this.#publish({ ...this.state, connected: false })
      this.#setConnection('resuming')
      this.#openSocket(generation)
      return
    }
    // 没对齐完就断了的流续不上：换一条新流，从头对齐。
    this.#runtimeVersion = undefined
    const disconnected = this.#waitForFirstTurn(this.state)
    this.#cliInput = undefined
    if (this.#stream && (this.#stream.epoch || this.#stream.lastSeq)) {
      this.#stream = this.#freshStream()
      this.#outbox.clear()
    }
    this.#historyReady = false
    this.#connectedSeen = false
    this.#sessionSnapshotSeen = false
    this.#toolPermissionSnapshotSeen = false
    this.#computerUsePermissionSnapshotSeen = false
    this.#buffer = []
    this.#publish({ ...disconnected, connected: false })
    this.#setConnection(reconnecting ? 'reconnecting' : 'connecting')
    void this.#preflight(generation)
  }

  async #preflight(generation: number) {
    const controller = this.#requestController()
    try {
      // A completed read before subscription is the only trustworthy old-record boundary.
      // 已加载过的历史只往后读新增的部分，不在慢隧道上整页重下；用户要求重新同步时整页读。
      const loaded = this.#fullResync ? undefined : this.historyPage
      const followed = loaded?.page?.tailCursor
        ? await this.#followFrom(loaded, controller.signal)
        : undefined
      if (!this.#valid(generation)) return
      const history =
        followed ??
        (await this.#options.client.history(
          this.#options.sessionId,
          undefined,
          { signal: controller.signal }
        ))
      if (!this.#valid(generation)) return
      this.#fullResync = false
      this.#preSubscribeHistory = history
      this.#preSubscribeJoined = followed !== undefined
      this.#openSocket(generation)
    } catch (error) {
      if (!this.#valid(generation) || controller.signal.aborted) return
      this.#retryHistory(error)
    } finally {
      this.#requests.delete(controller)
    }
  }

  /** 两次历史读取都随同步恢复清除提示。只有订阅前的首次失败允许保留自动首发。 */
  #retryHistory(error: unknown) {
    if (this.#isUnauthorized(error)) return this.#requirePairing()
    this.#report(error instanceof ApiError && error.status >= 500
      ? new ApiError('暂时无法读取会话历史，正在重试。', error.status, 'HISTORY_UNAVAILABLE')
      : error)
    this.#disconnect()
  }

  #openSocket(generation: number) {
    try {
      const stream = this.#streamsUnsupported ? undefined : this.#stream
      this.#awaitingAttach = !!stream
      if (!this.#resuming) this.#approvals.beginStream()
      const socket = this.#createSocket(
        stream && {
          id: stream.id,
          ...(this.#resuming && stream.epoch
            ? { resume: { epoch: stream.epoch, ack: stream.lastSeq } }
            : {}),
        }
      )
      this.#socket = socket
      // 这条连接现在才建，走的就是眼下最好的路：之前记下的换路请求不用再做。
      this.#migrateWanted = false
      this.#bind(socket, generation)
      this.#syncTimer = this.#timers.set(() => {
        if (!this.#valid(generation) || this.connection === 'ready') return
        this.#options.onError(new ApiError('连接电脑超时', 0, 'TIMEOUT'))
        this.#disconnect()
      }, SOCKET_OPEN_TIMEOUT_MS)
    } catch (error) {
      this.#report(error)
      this.#setConnection('offline')
    }
  }

  #createSocket(stream?: { id: string; resume?: { epoch: string; ack: number } }) {
    const options = buildSocketOptions(
      this.#options.client.host,
      this.#options.credential,
      this.#options.sessionId,
      this.#options.platform
    )
    return this.#options.socketFactory(
      stream ? { ...options, url: streamSocketUrl(options.url, stream) } : options
    )
  }

  /** 把一条连接设为会话正在用的那条。 */
  #bind(socket: SocketLike, generation: number) {
    const selection = this.#runtimeSelection
    if (selection) {
      const recheckRuntime = selection.confirmed && this.#stream?.synced === true &&
        (!this.#runtimeRequestIds || this.#runtimeVersion !== undefined)
      selection.confirmed = false
      if (selection.requestId && (!this.state.requestedRuntime || this.state.recheckRuntime)) {
        this.#publish({ ...this.state, requestedRuntime: selection.config, recheckRuntime })
      }
    }
    // 换路沿用同一代连接，旧路已排队的回调仍可能到达。
    const current = () => this.#socket === socket && this.#valid(generation)
    socket.onopen = () => {
      if (!current()) return
      this.#timers.clear(this.#syncTimer)
      this.#syncTimer = this.#timers.set(() => {
        if (!this.#valid(generation) || this.connection === 'ready') return
        this.#syncTimedOut()
      }, SYNC_TIMEOUT_MS)
      // 接回原来的流：等电脑答复能不能续，再决定要不要重新对齐。补发迟迟收不完也由上面的时限兜底。
      if (this.#resuming) return
      this.#setConnection('syncing')
      try {
        socket.send(JSON.stringify({ type: 'sync_state' }))
      } catch {
        this.#disconnect()
        return
      }
      this.#heartbeat(generation)
      // The stream is already subscribed before taking its HTTP baseline.
      void this.#initialHistory(generation)
    }
    socket.onmessage = ({ data }) => {
      if (current()) this.#receive(generation, data)
    }
    socket.onclose = ({ code }) => {
      if (!current()) return
      // 换路时电脑把流交给了新连接，用 4000 关掉旧的：等新连接答复，不当断线。
      if (code === STREAM_SUPERSEDED && this.#migration) return
      this.#disconnect()
      // Older gateways also use 1008 for restarts and rate limits. Only an
      // authenticated HTTP rejection can establish that pairing was revoked.
      if (code === 1006 || code === 1008) void this.#probeAuthorization()
    }
    socket.onerror = () => {
      if (current()) {
        this.#disconnect()
        void this.#probeAuthorization()
      }
    }
  }

  #receive(generation: number, data: unknown) {
    // 任何一帧都说明连接还活着：大消息在慢网上排在 pong 前面时，不能算心跳超时。
    // 回前台的探活不在此列，它只认自己的 pong（见 #probe）。
    this.#awaitingPong = false
    const frame = readStreamFrame(data)
    if (!frame) return
    if (frame.kind === 'attached') {
      this.#attached(generation, frame.frame)
      return
    }
    if (frame.kind === 'command_ack') {
      this.#outbox.acknowledge(frame.cseq)
      return
    }
    if (this.#awaitingAttach) {
      // 电脑没有先答复续传：它还不支持，这条连接照旧用。
      this.#awaitingAttach = false
      this.#streamsUnsupported = true
      if (this.#resuming) {
        this.#resuming = false
        this.#disconnect(true)
        return
      }
    }
    const stream = this.#streamActive() ? this.#stream : undefined
    if (stream && frame.seq !== undefined) {
      // 换路或补发时同一帧可能到两次。
      if (frame.seq <= stream.lastSeq) return
      stream.lastSeq = frame.seq
      if (!this.#migration && stream.lastSeq - stream.ackedSeq >= STREAM_ACK_EVERY)
        this.#acknowledgeFrames()
    }
    const event = parseServerEvent(frame.value)
    if (event?.type === 'pong') {
      this.#pong(generation)
      return
    }
    if (event && (event.type !== 'connected' || event.sessionId === this.#options.sessionId)) {
      if (event.type === 'connected') {
        this.#connectedSeen = true
        this.#runtimeRequestIds = event.runtimeRequestIds === true
      }
      if (event.type === 'session_state') this.#sessionSnapshotSeen = true
      if (event.type === 'permission_requests_snapshot') {
        if (event.toolRequestIds !== undefined) this.#toolPermissionSnapshotSeen = true
        if (event.computerUseRequestIds !== undefined) this.#computerUsePermissionSnapshotSeen = true
      }
      if (!this.#historyReady) {
        // Retire a previous page's card at wire arrival, even if this page is still loading history.
        if (event.type === 'permission_request') this.#approvals.observeInstance(event)
        this.#buffer.push(event)
      } else this.#applyEvent(event)
      this.#maybeReady()
    }
    // 认不出的帧也占一个帧号：补发是否收完按帧号算，不能因为它卡住。
    this.#finishReplay()
  }

  async #initialHistory(generation: number) {
    const controller = this.#requestController()
    try {
      // 订阅之后再往后读一次，补上订阅前那次读取和订阅之间落盘的记录。
      const pre = this.#preSubscribeHistory
      const followed = pre?.page?.tailCursor
        ? await this.#followFrom(pre, controller.signal)
        : undefined
      if (!this.#valid(generation)) return
      const history =
        followed && this.#preSubscribeJoined
          ? followed
          : await this.#joinLatest(
              followed ??
                (await this.#options.client.history(
                  this.#options.sessionId,
                  undefined,
                  { signal: controller.signal }
                )),
              controller.signal,
              SYNC_BRIDGE_BUDGET_MS
            )
      if (!this.#valid(generation)) return
      this.#setHistory(history)
      this.#historyEpoch++
      const items = this.#historyItems(history)
      this.#hydrating = true
      this.#captureTurnBaseline()
      // Keep uncertain local sends/partial output visible until server persistence catches up.
      const unfinished = this.state.items.filter(
        (item) =>
          (item.pending || (item.delivery === 'uncertain' && (item.guideId || item.expectedReplayUuid !== undefined))) &&
          item.id.startsWith('live:') &&
          !items.some(
            (saved) =>
              equivalent(saved, item) &&
              (item.type !== 'user' || !this.#pendingBaseIds.has(saved.id))
          )
      )
      this.#publish({
        ...this.state,
        items: [...items, ...unfinished],
        activeTextId: undefined,
        activeThinkingId: undefined,
        activeToolId: undefined,
      })
      // 新流收不到原连接的准入结果。先保留草稿，别让另一回合的完成帧确认它。
      if (this.requiresRuntimeRequestId) this.#markUndelivered()
      this.#historyReady = true
      const buffer = this.#buffer
      this.#buffer = []
      const replay = buffer.find(event => event.type === 'user_message_replay')
      const start = replay ? items.findLastIndex(item => item.type === 'user') : -1
      // An identified command is already in history. Its replay supplies the turn boundary
      // without inserting a second user row, so only the following output can overlap.
      const commandReplay = !!replay && start >= 0 && replaysStoredCommand(items[start], replay)
      this.#initialOverlap = start < 0 ? undefined : {
        suffix: items.slice(commandReplay ? start + 1 : start), commandReplay,
      }
      for (const event of buffer) this.#applyEvent(event)
      this.#hydrating = false
      this.#collapseInitialOverlap()
      this.#maybeReady()
      if (
        !this.state.turnActive &&
        this.state.items.some(
          (item) => item.id.startsWith('live:') && item.type !== 'error'
        )
      )
        this.#scheduleReconcile()
    } catch (error) {
      if (!this.#valid(generation) || controller.signal.aborted) return
      this.#retryHistory(error)
    } finally {
      this.#requests.delete(controller)
    }
  }

  #applyEvent(event: ServerEvent) {
    // A slash command has no admission ID, but the reducer can still confirm its own live row.
    const input = this.#cliInput?.clientMessageId || event.type === 'user_message_replay' ? this.#cliInput : undefined
    if ((event.type === 'error' || event.type === 'status') && event.clientMessageId !== undefined) {
      if (!input || input.clientMessageId !== event.clientMessageId) return
      if (event.type === 'status' && event.state === 'thinking' && input.item.expectedReplayUuid &&
          event.stopTurnId && event.stopTurnId !== input.item.expectedReplayUuid) return
      if (event.type === 'error') {
        if (!isCliInputRefusal(event)) return
        this.#rejectInput(input, event)
        return
      }
    }
    if (event.type === 'error' && event.code === 'STOP_TARGET_CHANGED') {
      this.#options.onError(new ApiError('停止目标已变化，请核对当前任务后重试。', 0, event.code))
      return
    }
    if (!this.#approvals.observe(event)) {
      // 只带请求号的回执无法确认当前实例已结束，交给待办快照核对。
      if ((event.type === 'permission_resolved' || event.type === 'error') && event.permissionType === 'tool') {
        const request = this.state.permissions.find(item => item.requestId === event.requestId)
        if (request?.requestInstanceId && !event.requestInstanceId) this.#requestSync('tool')
        else if (request && event.type === 'error' && event.approvalOutcome === 'rejected' &&
            event.requestInstanceId === request.requestInstanceId && this.#approvals.awaitingRemoteSubmission(request))
          this.#requestSync('tool')
      }
      return
    }
    const guide = this.#guide
    if (event.type === 'error' && event.guideId) {
      if (event.guideId !== guide?.guideId) return
      const next = chatReducer(this.state, event)
      this.#guide = undefined
      if (next === this.state) return
      this.#publish(next)
      if (!next.items.some(item => item.guideId === event.guideId)) guide.onRejected()
      return
    }
    if (event.type === 'user_message_replay' && event.guideId === guide?.guideId) this.#guide = undefined
    const pending = this.#pendingConfig
    const runtimeAck = pending?.type === 'set_runtime_config' && event.type === 'runtime_config_applied'
    if (event.type === 'runtime_config_applied') {
      const requested = this.state.requestedRuntime
      const selection = this.#runtimeSelection
      const version = event.configVersion !== undefined && Number.isSafeInteger(event.configVersion) && event.configVersion >= 0
        ? event.configVersion : undefined
      const previous = this.#runtimeVersion
      if (version !== undefined && previous !== undefined && version < previous) return
      // During resume a peer's change must retire the old choice before the page can rebind it.
      if (requested && !runtimeAck) {
        if (this.state.recheckRuntime && (version !== previous || !runtimeMatches(event, requested, true)))
          this.invalidateRuntime(requested)
        return
      }
      if (selection) {
        const protectedRoute = !!selection.requestId
        if (!runtimeAck && previous !== undefined && version !== previous &&
            (!protectedRoute || event.runtimeRequestId !== selection.requestId))
          return this.invalidateRuntime(selection.config)
        const matches = runtimeMatches(event, selection.config, protectedRoute) &&
          (protectedRoute || sameRuntimeModes(event, selection.config))
        const requestedMatches = runtimeMatches(event.requestedConfig ?? event, selection.config, protectedRoute)
        if (runtimeAck && protectedRoute && event.runtimeRequestId !== selection.requestId) {
          // Legacy corrections may reject this choice, never confirm it.
          if (event.runtimeRequestId !== undefined || matches || !requestedMatches) return
        }
        if (runtimeAck && !protectedRoute && !requestedMatches) return
        const staleCorrection = !!event.requestedConfig && !requestedMatches
        if (protectedRoute ? !matches || staleCorrection : !matches && staleCorrection) {
          this.invalidateRuntime(selection.config)
          return
        }
        // An unsolicited change can invalidate a receipt but cannot grant a new one.
        selection.confirmed = matches && !staleCorrection && (runtimeAck || selection.confirmed)
      }
      // Equivalent snapshots must not retire the current composer or its scheduled queue flush.
      if (!runtimeAck && !event.requestedConfig && !this.state.antigravity && this.state.runtime && version === previous) {
        if (runtimeMatches(event, this.state.runtime, true)) return
        // A provider switch advances the version. Conflicting owners require a fresh selection.
        if (this.#runtimeRequestIds && version !== undefined && event.providerId !== this.state.runtime.providerId)
          return this.invalidateRuntime(this.state.runtime)
      }
      this.#runtimeVersion = version
    }
    const modeAck =
      pending?.type === 'set_permission_mode' &&
      event.type === 'permission_mode_changed' &&
      event.mode === pending.mode
    const wasActive = this.state.turnActive
    let next = chatReducer(this.state, event)
    // After an ordinary selection was used, a peer's new provider needs its own revision.
    const switchedProvider = event.type === 'runtime_config_applied' && this.#runtimeRequestIds &&
      !this.#runtimeSelection && this.state.runtimeSelected && event.providerId !== this.state.runtime?.providerId
    if (switchedProvider || (event.type === 'antigravity_session' && next !== this.state && next.antigravity)) {
      this.#runtimeSelection = undefined
      next = {
        ...next, requestedRuntime: undefined, runtimeSelected: undefined,
        runtimeEditRevision: undefined, runtimeOrdinaryProvider: undefined, recheckRuntime: false,
      }
    }
    if (runtimeAck) next = {
      ...next, requestedRuntime: undefined, runtimeSelected: true,
      ...(next.error && ['RUNTIME_CONFIG_INVALID', 'CONFIG_TIMEOUT'].includes(next.error.code) && { error: undefined }),
    }
    if (event.type === 'error' && event.code === 'RUNTIME_CONFIG_INVALID' && this.#runtimeSelection?.requestId) {
      this.#runtimeSelection.confirmed = false
      next = { ...next, requestedRuntime: this.#runtimeSelection.config, recheckRuntime: false }
    }
    if (input && event.type === 'status' && event.clientMessageId === input.clientMessageId && event.state === 'thinking') {
      // The server announces this turn before admission. A refusal may still follow.
      input.announced = true
      if (input.cseq !== undefined) this.#outbox.drop(input.cseq)
      if (event.stopTurnId || input.item.expectedReplayUuid === null) {
        input.item = { ...input.item, expectedReplayUuid: event.stopTurnId || undefined, legacyReplayAcknowledged: undefined }
        next = { ...next, items: next.items.map(item => item.id === input.item.id ? input.item : item) }
      }
    } else if (input?.steering && !input.announced && event.type === 'message_complete') {
      // The previous turn may finish while this follow-up is still awaiting admission.
      next = { ...next, items: next.items.map(item => item.id === input.item.id ? input.item : item) }
    } else if (input && ((event.type === 'status' && event.state === 'idle' && event.clientMessageId === input.clientMessageId) ||
        (event.type === 'user_message_replay' && !next.items.some(item => item.id === input.item.id && item.awaitingReplay)))) {
      this.#finishInput(input)
    }
    if (event.type === 'permission_request' && this.#approvals.recoverRejectedSubmission(event)) {
      // Ordinary refreshes preserve submitting. A matching refusal restores this card only.
      next = { ...next, permissions: next.permissions.map(item => approvalKey(item) === approvalKey(event) ? event : item) }
    }
    if (event.type === 'user_message_replay' && next.error?.code === 'DELIVERY_UNCONFIRMED' && this.#firstTask) {
      const { id } = this.#firstTask
      if (this.state.items.some(item => item.id === id && item.delivery === 'uncertain') &&
          next.items.some(item => item.id === id && item.delivery === 'confirmed'))
        next = { ...next, error: undefined }
    }
    const agyAck = event.type === 'antigravity_session' && next !== this.state &&
      (event.configStatus === 'failed' || (pending?.type === 'set_antigravity_config' &&
        (event.configStatus === 'deferred' ||
          next.antigravity?.configuration?.[pending.key]?.current === pending.value)))
    if (pending && (runtimeAck || modeAck || agyAck || runtimeTarget(next) !== runtimeTarget(this.state) ||
        (event.type === 'error' && !event.requestId))) {
      this.#clearConfigPending()
      next = { ...next, configPending: false }
    }
    if (!wasActive && next.turnActive) {
      this.#turnEpoch++
      this.#captureTurnBaseline()
    }
    this.#publish(next)
    this.#collapseInitialOverlap()
    if (event.type === 'error' && event.requestId && event.permissionType) this.#requestSync(event.permissionType)
    // A stopped turn can finish with idle alone after its final tool results are persisted.
    if (event.type === 'message_complete' || (wasActive && event.type === 'status' && event.state === 'idle')) {
      this.#scheduleReconcile()
    }
  }

  #requestSync(kind?: 'tool' | 'computer_use') {
    if (this.#socket?.readyState !== 1) return
    if (kind && this.#replaying()) {
      // 补发里可能紧跟着终态或快照，收完再统一查询。
      if (kind === 'tool') this.#toolPermissionSnapshotSeen = false
      return
    }
    try { this.#socket.send(JSON.stringify({ type: 'sync_state' })) }
    catch (error) { this.#report(error) }
  }

  #maybeReady() {
    if (
      !this.#historyReady ||
      !this.#connectedSeen ||
      !this.#sessionSnapshotSeen ||
      !this.#toolPermissionSnapshotSeen ||
      !this.#computerUsePermissionSnapshotSeen ||
      this.#socket?.readyState !== 1
    )
      return
    // 续传接回时这些都还是上次对齐留下的：是否就绪由补发收完决定（见 #finishReplay）。
    if (this.connection === 'ready' || this.connection === 'resuming') return
    this.#timers.clear(this.#syncTimer)
    this.#syncTimer = undefined
    this.#retries = 0
    if (this.#streamActive()) this.#stream!.synced = true
    this.#syncEpoch++
    // 新流收不到原流的首发回执。电脑上已有其他回合也不能代它确认。
    if (!this.state.turnActive || this.state.items.some(item => item.pending && item.expectedReplayUuid === null))
      this.#markUndelivered()
    this.#setConnection('ready')
    this.#afterReady()
  }

  /** 还在等电脑确认的用户消息改成「未确认送达」，让用户决定要不要重发。 */
  #markUndelivered() {
    this.#cliInput = undefined
    if (!this.state.items.some((item) => item.type === 'user' && item.pending)) return
    this.#publish({
      ...this.state,
      items: this.state.items.map((item) =>
        item.type === 'user' && item.pending
          ? { ...item, pending: false, delivery: 'uncertain' }
          : item
      ),
      error: {
        message: '上一条消息未确认送达，请检查电脑后再决定是否重发',
        code: 'DELIVERY_UNCONFIRMED',
      },
    })
  }

  /** 就绪之后：没就绪时出现的更好的路，现在换过去。 */
  #afterReady() {
    if (!this.#migrateWanted) return
    this.#migrateWanted = false
    this.#beginMigration()
  }

  #scheduleReconcile(attempt = 0, turnEpoch = this.#turnEpoch) {
    if (this.#cliInput?.clientMessageId && this.state.items.some(item => item.id === this.#cliInput?.item.id && item.pending)) return
    this.#timers.clear(this.#refreshTimer)
    const generation = this.#generation
    this.#refreshTimer = this.#timers.set(
      () => {
        if (
          this.#valid(generation) &&
          !this.state.turnActive &&
          turnEpoch === this.#turnEpoch
        )
          void this.#reconcile(generation, turnEpoch, attempt)
      },
      [100, 500, 1500][attempt] ?? 1500
    )
  }

  async #reconcile(generation: number, turnEpoch: number, attempt: number) {
    const controller = this.#requestController()
    const stale = () =>
      !this.#valid(generation) ||
      this.state.turnActive ||
      turnEpoch !== this.#turnEpoch
    try {
      // 先接回已加载的历史再对账：这一轮超过一页（大图、读了很多文件）时，用户那条消息
      // 不在最新一页里，只拿最新一页比永远对不上，界面会一直停在实时状态，直到下次重连整体替换。
      // 能往后读就只读这一轮新增的记录。
      const loaded = this.historyPage
      const followed = loaded?.page?.tailCursor
        ? await this.#followFrom(loaded, controller.signal)
        : undefined
      if (stale()) return
      const history =
        followed ??
        (await this.#joinLatest(
          await this.#options.client.history(
            this.#options.sessionId,
            undefined,
            { signal: controller.signal }
          ),
          controller.signal
        ))
      if (stale()) return
      const items = this.#historyItems(history)
      const live = this.state.items.filter(
        (item) =>
          item.id.startsWith('live:') &&
          !this.#priorLiveIds.has(item.id) &&
          ['assistant', 'tool', 'user'].includes(item.type) &&
          item.delivery !== 'uncertain' &&
          (!!item.text || !!item.toolUseId || !!item.attachments?.length)
      )
      const added = items
        .filter((item) => {
          const prior = this.#turnBaseItems.get(item.id)
          return !prior || !equivalent(prior, item)
        })
        .filter((item) => ['assistant', 'tool', 'user'].includes(item.type))
      // Some runtimes flush the transcript after message_complete. Do not erase fresh output.
      let caughtUp = !live.length || endsWithItems(added, live)
      // Joining mid-turn can split one assistant block between persisted prefix and live suffix.
      if (!caughtUp && live[0]?.type === 'assistant') {
        const prior = [...this.#turnBaseItems.values()].at(-1)
        if (prior?.type === 'assistant')
          caughtUp = endsWithItems(added, [
            { ...live[0], text: prior.text + live[0].text },
            ...live.slice(1),
          ])
      }
      if (!caughtUp) {
        if (attempt < 2) this.#scheduleReconcile(attempt + 1, turnEpoch)
        return
      }
      this.#setHistory(history)
      this.#historyEpoch++
      this.#initialOverlap = undefined
      const uncertain = this.state.items.filter(
        (item) =>
          item.delivery === 'uncertain' &&
          !items.some(
            (saved) =>
              equivalent(saved, item) && !this.#pendingBaseIds.has(saved.id)
          )
      )
      this.#publish({ ...this.state, items: [...items, ...uncertain] })
    } catch (error) {
      if (!this.#valid(generation) || controller.signal.aborted) return
      if (this.#isUnauthorized(error)) this.#requirePairing()
      else this.#report(error)
    } finally {
      this.#requests.delete(controller)
    }
  }

  async #reloadHistory(generation: number) {
    const controller = this.#requestController()
    const historyEpoch = ++this.#historyEpoch
    try {
      const history = await this.#options.client.history(
        this.#options.sessionId,
        undefined,
        { signal: controller.signal }
      )
      if (!this.#valid(generation) || historyEpoch !== this.#historyEpoch)
        return
      // 会话被改写过，旧的游标链作废，只用最新一页。
      this.#olderPages.clear()
      this.#setHistory(history)
      this.#publish({
        ...this.state,
        items: this.#historyItems(history, true),
      })
    } catch (error) {
      if (!this.#valid(generation) || controller.signal.aborted) return
      if (this.#isUnauthorized(error)) this.#requirePairing()
      else this.#report(error)
    } finally {
      this.#requests.delete(controller)
    }
  }

  #heartbeat(generation: number) {
    const due = this.#now() + HEARTBEAT_MS
    this.#heartbeatTimer = this.#timers.set(() => {
      if (!this.#valid(generation) || this.#socket?.readyState !== 1) return
      if (this.#now() - due > HEARTBEAT_LATE_MS) {
        this.#probe()
        return
      }
      if (this.#awaitingPong) {
        this.#disconnect()
        return
      }
      try {
        this.#sendPing()
        this.#awaitingPong = true
      } catch {
        this.#disconnect()
        return
      }
      this.#heartbeat(generation)
    }, HEARTBEAT_MS)
  }

  /**
   * 发一个 ping，限时内等到它的 pong 就说明连接还活着；否则立即重连，不等退避。
   * 挂起期间压在缓冲里的旧帧、挂起前那个 ping 的 pong 一回来就会送到，它们只能说明
   * 连接当时还通，所以这里只认这次 ping 的 pong（同一条连接上 pong 按顺序回来）。
   */
  #probe() {
    if (this.#probeTimer !== undefined || this.#socket?.readyState !== 1) return
    const generation = this.#generation
    // 挂起前发出的 ping 可能永远等不到 pong：交给这次探活判断，不让心跳误杀。
    this.#timers.clear(this.#heartbeatTimer)
    this.#heartbeatTimer = undefined
    this.#awaitingPong = false
    try {
      this.#sendPing()
    } catch {
      this.#disconnect(true)
      return
    }
    this.#probePongs = this.#pingsInFlight
    this.#probeTimer = this.#timers.set(() => {
      this.#probeTimer = undefined
      if (this.#valid(generation)) this.#disconnect(true)
    }, RESUME_PROBE_TIMEOUT_MS)
  }

  #sendPing() {
    // 旧流可能在准入结束前关闭。只向电脑核对仍悬而未决的回合，不能靠超时置空闲。
    const { turnActive, requestedRuntime, stopTurnId } = this.state
    if (turnActive && requestedRuntime) {
      const input = this.#unconfirmedAccountInput()
      if (input && (!input.expectedReplayUuid || !stopTurnId || input.expectedReplayUuid === stopTurnId))
        this.#requestSync()
    }
    this.#socket!.send(this.#pingText())
    this.#pingsInFlight++
  }

  #pong(generation: number) {
    this.#pingsInFlight = Math.max(0, this.#pingsInFlight - 1)
    if (this.#probeTimer === undefined || --this.#probePongs > 0) return
    this.#timers.clear(this.#probeTimer)
    this.#probeTimer = undefined
    this.#heartbeat(generation)
  }

  #disconnect(immediate = false) {
    if (this.#disposed || this.#pairingRequired) return
    // 从就绪掉线不算失败；之后每次建连没成才算，连着两次就该告诉用户了。
    if (this.connection !== 'ready') this.#failures++
    this.#generation++
    this.#cleanup()
    this.#publish({ ...this.state, connected: false })
    this.#setConnection('reconnecting')
    const delay = immediate
      ? 0
      : Math.min(30000, 500 * 2 ** Math.min(this.#retries++, 6))
    this.#reconnectTimer = this.#timers.set(() => {
      if (!this.#disposed && !this.#pairingRequired) this.#connect(true)
    }, delay)
  }

  #requirePairing() {
    this.#pairingRequired = true
    this.#generation++
    this.#cleanup()
    this.#publish({ ...this.state, connected: false })
    this.#setConnection('pairing_required')
    this.#options.onError(
      new ApiError('连接凭据已失效，请重新配对电脑', 401, 'PAIRING_REQUIRED')
    )
  }

  async #probeAuthorization() {
    // Native WebSocket handshake failures often hide HTTP 401 behind close 1006.
    // 只问凭据是否还有效（几个字节），不为此在慢隧道上下载一整页历史；连着断时 30 秒问一次就够。
    if (this.#authProbing) return
    const now = this.#now()
    if (this.#authProbedAt !== undefined && now - this.#authProbedAt < AUTH_PROBE_INTERVAL_MS) return
    this.#authProbedAt = now
    this.#authProbing = true
    const generation = this.#generation
    const controller = this.#requestController()
    try {
      await this.#options.client.verify({ signal: controller.signal })
    } catch (error) {
      if (
        this.#valid(generation) &&
        !controller.signal.aborted &&
        this.#isUnauthorized(error)
      )
        this.#requirePairing()
    } finally {
      this.#requests.delete(controller)
      this.#authProbing = false
    }
  }

  #cleanup() {
    if (this.#disposed) this.#olderPages.clear()
    for (const timer of [
      this.#reconnectTimer,
      this.#probeTimer,
      this.#heartbeatTimer,
      this.#syncTimer,
      this.#refreshTimer,
      this.#configTimer,
    ])
      this.#timers.clear(timer)
    this.#reconnectTimer =
      this.#probeTimer =
      this.#heartbeatTimer =
      this.#syncTimer =
      this.#refreshTimer =
        undefined
    this.#awaitingPong = false
    this.#pendingConfig = undefined
    this.#configTimer = undefined
    this.state = { ...this.state, configPending: false }
    this.#paginationPending = false
    for (const request of this.#requests) request.abort()
    this.#requests.clear()
    if (this.#stream) this.#stream.replay = undefined
    this.#dropMigration()
    this.#pingsInFlight = this.#probePongs = 0
    if (this.#socket) {
      const socket = this.#socket
      this.#socket = undefined
      retire(socket)
    }
  }

  #valid(generation: number) {
    return (
      !this.#disposed &&
      !this.#pairingRequired &&
      generation === this.#generation
    )
  }
  #captureTurnBaseline() {
    this.#turnBaseItems = new Map(
      normalizeHistory(
        (this.#hydrating ? this.#preSubscribeHistory : this.historyPage)
          ?.messages ?? []
      ).map((item) => [item.id, item])
    )
    this.#priorLiveIds = new Set(
      this.state.items
        .filter((item) => item.id.startsWith('live:'))
        .map((item) => item.id)
    )
  }
  #collapseInitialOverlap() {
    if (!this.#initialOverlap) return
    const { suffix, commandReplay } = this.#initialOverlap
    if (commandReplay && this.#hydrating) return
    const live = this.state.items.filter((item) => item.id.startsWith('live:'))
    // Without the turn's user boundary there is no safe text-only overlap decision.
    if (!commandReplay && live[0]?.type !== 'user') return
    if (
      !suffix.length ||
      suffix.length > live.length ||
      !suffix.every((item, index) => compatiblePrefix(item, live[index]))
    )
      return
    if (!commandReplay) {
      const beforeSubscription = new Map(
        normalizeHistory(this.#preSubscribeHistory?.messages ?? []).map(
          (item) => [item.id, item]
        )
      )
      // Equal text from a completed pre-subscription turn is never evidence of overlap.
      if (suffix.some((item) => {
        const prior = beforeSubscription.get(item.id)
        return prior && equivalent(prior, item)
      })) return
    }
    const ids = new Set(suffix.map((item, index) => {
      const replay = live[index]
      return commandReplay && !replay.pending && equivalent(item, replay) ? replay.id : item.id
    }))
    this.#initialOverlap = undefined
    if (this.state.items.some((item) => ids.has(item.id)))
      this.#publish({
        ...this.state,
        items: this.state.items.filter((item) => !ids.has(item.id)),
      })
  }
  #clearConfigPending() {
    this.#timers.clear(this.#configTimer)
    this.#configTimer = undefined
    this.#pendingConfig = undefined
    this.state = { ...this.state, configPending: false }
  }
  #isUnauthorized(error: unknown) {
    return error instanceof ApiError && error.status === 401
  }
  #requestController() {
    const controller = new AbortController()
    this.#requests.add(controller)
    return controller
  }
  #publish(state: ChatState) {
    const input = this.#cliInput
    if (input && state.items !== this.state.items && !state.items.some(item => item.id === input.item.id))
      this.#finishInput(input)
    this.state = state
    this.#options.onState(state)
  }
  #setHistory(page: HistoryPage) {
    this.historyPage = page
    this.#options.history?.write(page)
  }
  #historyItems(page: HistoryPage, keepLive = false) {
    const items = normalizeHistory(page.messages)
    const commands = new Map(items.filter(item => item.commandHistory && item.sourceMessageId)
      .map(item => [item.sourceMessageId, item]))
    for (const current of this.state.items) {
      const saved = commands.get(current.sourceMessageId)
      // Keep previews in the view only, after the same command and staged paths agree.
      if (saved?.attachments && current.commandHistory && current.attachments?.some(value => value.data)) {
        const attachments = saved.attachments.map((value, index) => {
          const local = current.attachments?.[index]
          return value.path && !value.data && local?.data && local.path === value.path
            ? { ...value, data: local.data } : value
        })
        if (equivalent({ ...saved, attachments }, current)) saved.attachments = attachments
      }
      if (!keepLive || !current.id.startsWith('live:')) continue
      if (saved && identifiedCommandReplay(saved, current) && equivalent(saved, current)) continue
      items.push(current)
    }
    return items
  }
  /**
   * 把重新读到的最新一页接到已加载的历史上。新增超过一页时往前补几页再接；
   * 最新一页的开头已在已加载范围里却对不上，说明会话被改写，只用最新的。
   */
  async #joinLatest(latest: HistoryPage, signal: AbortSignal, budgetMs?: number) {
    let page = latest
    // 补页有自己的时限；超时只是少接几页，不算同步失败。
    const bridge = new AbortController()
    const stop = () => bridge.abort()
    signal.addEventListener('abort', stop, { once: true })
    const deadline = budgetMs === undefined ? undefined : this.#timers.set(stop, budgetMs)
    try {
      for (let bridged = 0; ; bridged++) {
        const loaded = this.historyPage
        const joined = stitchLatestPage(loaded, page)
        if (joined) return joined
        const cursor = page.page?.nextCursor
        const first = page.messages[0]?.id
        if (
          bridged >= BRIDGE_PAGES ||
          !cursor ||
          loaded?.messages.some((entry) => entry.id === first)
        )
          return page
        try {
          page = mergeHistoryPages(page, await this.#olderPage(cursor, bridge.signal))
        } catch (error) {
          if (signal.aborted || this.#isUnauthorized(error)) throw error
          return page
        }
      }
    } finally {
      signal.removeEventListener('abort', stop)
      if (deadline !== undefined) this.#timers.clear(deadline)
    }
  }
  /**
   * 从 `base` 的末尾往后读新增的记录并接上。会话被改写（409）、游标不认识（旧电脑 400）
   * 或几页内读不到尾时返回 undefined，由调用方改读最新一页。
   */
  async #followFrom(base: HistoryPage, signal: AbortSignal) {
    let page = base
    for (let reads = 0; reads < FOLLOW_PAGES; reads++) {
      const cursor = page.page?.tailCursor
      if (!cursor) return undefined
      let delta: HistoryPage
      try {
        delta = await this.#options.client.history(this.#options.sessionId, cursor, { signal })
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof ApiError &&
          (error.status === 409 || error.status === 400)
        )
          return undefined
        throw error
      }
      // 旧电脑不认 follow，把游标当普通的「更新的页」读，回一页空的、不带 tailCursor：
      // 这不是「已读到末尾」，改读最新一页。
      if (!delta.page?.tailCursor) return undefined
      page = appendFollowPage(page, delta)
      if (delta.page?.tailComplete !== false) return page
    }
    return undefined
  }
  /**
   * 同一个游标对应的旧页内容不变（会话被改写时最新一页会给出新游标），
   * 对账重试和补页可以直接复用，不必在慢网上再下一遍。
   */
  async #olderPage(cursor: string, signal: AbortSignal) {
    const known = this.#olderPages.get(cursor)
    if (known) return known
    const older = await this.#options.client.history(this.#options.sessionId, cursor, { signal })
    this.#olderPages.set(cursor, older)
    for (const oldest of this.#olderPages.keys()) {
      if (this.#olderPages.size <= OLDER_PAGE_MEMO) break
      this.#olderPages.delete(oldest)
    }
    return older
  }
  #setConnection(connection: ConnectionState) {
    this.connection = connection
    if (connection === 'ready') this.#failures = 0
    this.#holdGate(
      connection === 'connecting' ||
        connection === 'syncing' ||
        connection === 'resuming' ||
        connection === 'reconnecting'
    )
    this.#options.onConnection(connection)
  }
  #holdGate(busy: boolean) {
    if (busy) this.#releaseGate ??= this.#options.gate?.hold()
    else {
      this.#releaseGate?.()
      this.#releaseGate = undefined
    }
  }
  #now() {
    return (this.#options.clock ?? Date.now)()
  }
  #freshStream() {
    return { id: this.#options.newStreamId!(), synced: false, lastSeq: 0, ackedSeq: 0 }
  }
  /** 电脑接上了这条流（不是旧电脑、也不是还在等它答复）。 */
  #streamActive() {
    return !this.#streamsUnsupported && !!this.#stream?.epoch && !this.#awaitingAttach
  }
  #newInputId() {
    const nonce = this.#options.newStreamId?.() ?? newStreamId(globalThis.crypto)
    return `${nonce}-${++inputSequence}`
  }
  #identifyInput(message: Extract<ClientMessage, { type: 'user_message' }>, onRejected?: () => void) {
    if (!onRejected || this.state.antigravity || !canIdentifyCliInput(message)) return
    return { ...message, clientMessageId: this.#newInputId() }
  }

  #trackFirstTask(state: ChatState, cseq?: number) {
    const item = state.items.at(-1)
    if (!item?.pending || item.type !== 'user') return state
    this.#firstTask = { cseq, id: item.id }
    return state.stopTurnId === undefined ? state : this.#waitForFirstTurn(state)
  }

  // 支持回合号的电脑从首发起就等本机 thinking。旧端只在断线后隔离补发和历史。
  #waitForFirstTurn(state: ChatState, cack?: number): ChatState {
    const input = this.#cliInput
    if (!input?.clientMessageId || input.announced || input.item.id !== this.#firstTask?.id) return state
    const legacyReplayAcknowledged = state.stopTurnId === undefined && cack !== undefined &&
      input.cseq !== undefined && input.cseq <= cack
    if (input.item.expectedReplayUuid === null && input.item.legacyReplayAcknowledged === legacyReplayAcknowledged) return state
    const current = state.items.find(item => item.id === input.item.id)
    if (!current?.pending) return state
    input.item = { ...current, expectedReplayUuid: null, legacyReplayAcknowledged }
    return { ...state, items: state.items.map(item => item === current ? input.item : item) }
  }

  #rejectInput(input: CliInput, event?: Extract<ServerEvent, { type: 'error' }>) {
    this.#finishInput(input)
    const next = { ...this.state, items: this.state.items.filter(item => item.id !== input.item.id) }
    this.#publish(event ? chatReducer(next, event) : next)
    input.onRejected()
    // Optimistic thinking may already belong to another turn. Only the host can settle it.
    if (this.state.turnActive) this.#requestSync()
  }

  #finishInput(input: CliInput) {
    this.#cliInput = undefined
    if (input.cseq !== undefined) this.#outbox.drop(input.cseq)
  }

  #encode(message: ClientMessage): { text: string; cseq?: number } | undefined {
    // Both ordinary sends and steering must spend this socket's confirmed receipt.
    if (message.type === 'user_message') {
      message = { ...message, runtimeRequestId: this.#runtimeSelection?.requestId }
    }
    const frame: { text: string; cseq?: number } = this.#streamActive()
      ? this.#outbox.encode(message, runtimeTarget(this.state)) : { text: JSON.stringify(message) }
    try {
      validateEncodedMessageSize(frame.text, this.#options.client.host.auth)
      return frame
    } catch (error) {
      if (frame.cseq !== undefined) this.#outbox.drop(frame.cseq)
      this.#options.onError(error instanceof Error ? error : new Error(String(error)))
      return undefined
    }
  }
  /**
   * 当场没发出去的命令：撤回编号（界面已告诉用户它没发出、不会自动重试，续传后也不能悄悄补发），
   * 再按断线处理。
   */
  #unsent(encoded: { cseq?: number }) {
    if (encoded.cseq !== undefined) this.#outbox.drop(encoded.cseq)
    this.#options.onError(
      new ApiError('发送失败，消息没有自动重试', 0, 'SEND_FAILED')
    )
    this.#disconnect()
  }
  /** 续传或换路接上后，补发还没收完：新命令不能抢在断线前没执行的命令前面。 */
  #replaying() {
    return this.#stream?.replay !== undefined
  }
  /** 离开或重新对齐前告诉电脑这条流不用再留（套接字已断就让它自己过期）。 */
  #endStream() {
    if (!this.#streamActive() || this.#socket?.readyState !== 1) return
    try {
      this.#socket.send(JSON.stringify({ type: 'stream_end' }))
    } catch {
      /* The socket is already gone; the server lets the stream expire. */
    }
  }
  /**
   * 能告诉电脑「已收到」的帧号。换路途中不超过新连接请求续传时带的帧号：否则电脑先按
   * 旧连接上的确认裁掉缓冲，新连接接上时帧号就对不上（断档），只能从头对齐。
   */
  #ackable() {
    const stream = this.#stream!
    return this.#migration ? Math.min(stream.lastSeq, this.#migration.ack) : stream.lastSeq
  }
  #pingText() {
    if (!this.#streamActive()) return JSON.stringify({ type: 'ping' })
    const ack = this.#ackable()
    this.#stream!.ackedSeq = ack
    return JSON.stringify({ type: 'ping', ack })
  }
  #acknowledgeFrames() {
    const stream = this.#stream
    if (!stream || this.#socket?.readyState !== 1) return
    try {
      const ack = this.#ackable()
      this.#socket.send(JSON.stringify({ type: 'stream_ack', ack }))
      stream.ackedSeq = ack
    } catch {
      /* The heartbeat notices a dead socket. */
    }
  }
  /** 电脑答复了续传请求。 */
  #attached(generation: number, attached: StreamAttached) {
    const stream = this.#stream
    if (!stream || !this.#awaitingAttach) return
    this.#awaitingAttach = false
    stream.epoch = attached.epoch
    if (!this.#resuming) {
      // 新流：会话连接刚打开，照常对齐。
      stream.lastSeq = stream.ackedSeq = attached.next - 1
      return
    }
    this.#resuming = false
    if (!attached.resumed) {
      // 电脑那边这条流已经不在了（过期、断档、电脑重启）。它不会为这个套接字打开会话、
      // 随后用 4001 关掉它，所以不用发 stream_end：换新流从头对齐（关闭事件到时这条连接已作废）。
      stream.synced = false
      this.#connect(true)
      return
    }
    this.#heartbeat(generation)
    this.#resumed(attached)
  }
  /** 电脑接回了这条流（续传或换路）：记下从哪里补发，等补发收完再重发没执行的命令。 */
  #resumed(attached: StreamAttached) {
    const stream = this.#stream!
    // 换路时旧连接可能已经收到比请求时更新的帧，补发里重复的按帧号丢掉。
    stream.lastSeq = Math.max(stream.lastSeq, attached.next - 1)
    stream.ackedSeq = attached.next - 1
    stream.replay = { until: attached.last, cack: attached.cack, checkingApprovals: false }
    this.state = this.#waitForFirstTurn(this.state, attached.cack)
    // 收到命令不等于执行端已作出决定。补发里有待办快照时可以直接用它核对。
    this.#toolPermissionSnapshotSeen = !this.#approvals.awaitingToolResult(this.state, attached.cack)
    this.#outbox.acknowledge(attached.cack)
    this.#finishReplay()
  }

  #syncTimedOut() {
    const replay = this.#stream?.replay
    // All stream frames and approvals have arrived. A slow directory must not restart this socket.
    if (replay?.inputCheck) {
      replay.inputCheck.abort()
      this.#requests.delete(replay.inputCheck)
      replay.inputCheck = undefined
      replay.inputAllowed = false
      this.#finishReplay()
      if (this.#stream?.replay !== replay) return
    }
    this.#options.onError(new ApiError('会话同步超时', 0, 'SYNC_TIMEOUT'))
    this.#disconnect()
  }

  #releaseExhaustedApproval(message: ClientMessage, cseq: number, cack: number) {
    if (message.type !== 'permission_response' && message.type !== 'computer_use_permission_response') return
    const kind = message.type === 'permission_response' ? 'tool' : 'computer_use'
    const { requestId } = message
    const requestInstanceId = message.type === 'permission_response' ? message.requestInstanceId : undefined
    if (!this.#approvals.releaseUndelivered(kind, requestId, cseq, cack, requestInstanceId)) return
    // 前面的卡片可能仍在等回执。只重置当前显示的同一条审批。
    if (kind !== 'tool') return
    const selected = selectToolApproval(this.#options.client.host.id, this.state)?.request
    if (!selected || approvalKey(selected) !== approvalKey(message)) return
    this.#publish({
      ...this.state,
      error: {
        code: 'APPROVAL_NOT_DELIVERED', message: '电脑未收到这次审批，请重新选择。',
        requestId, requestInstanceId: selected.requestInstanceId, permissionType: kind, approvalOutcome: 'rejected',
      },
    })
  }

  /**
   * 补发收完后，把断线前发出、电脑还没执行的命令按原编号、原顺序再发一次（电脑会去重），
   * 之后才就绪、才放行新命令。补发里已经处理掉的决定（别的设备批了、超时了）不再发；
   * 同一条重发过两次还没执行的，不再转圈，按「未确认送达」交给用户。
   */
  #finishReplay() {
    const stream = this.#stream
    if (
      !stream?.replay ||
      stream.lastSeq < stream.replay.until ||
      this.#socket?.readyState !== 1
    )
      return
    const replay = stream.replay
    if (replay.inputCheck) return
    if (replay.checkingApprovals && (!this.#toolPermissionSnapshotSeen || !this.#computerUsePermissionSnapshotSeen))
      return
    const queued = this.#outbox.unacknowledged(0)
    if (!replay.checkingApprovals) {
      // Computer Use 超时可能只从电脑的待办表移除。写入抛错时也要等本次查询的快照。
      const checkTools = stream.failedApproval?.kind === 'tool' ||
        (!this.#toolPermissionSnapshotSeen && this.state.permissions.length > 0) ||
        queued.some(item => item.resends >= MAX_COMMAND_RESENDS && item.message.type === 'permission_response' &&
          this.#approvals.canSend(this.state, item.message, item.cseq))
      const checkComputerUse = this.state.computerUsePermissions.length > 0
      if (checkTools || checkComputerUse) {
        replay.checkingApprovals = true
        this.#toolPermissionSnapshotSeen = !checkTools
        this.#computerUsePermissionSnapshotSeen = !checkComputerUse
        try { this.#socket.send(JSON.stringify({ type: 'sync_state' })) }
        catch { this.#disconnect() }
        return
      }
    }
    const input = this.#cliInput
    if (input?.pairedProvider && replay.inputAllowed === undefined && input.cseq !== this.#firstTask?.cseq &&
        queued.some(item => item.cseq === input.cseq && item.resends < MAX_COMMAND_RESENDS)) {
      const source = input.pairedProvider
      const { id, implicit, editRevision } = source
      const sameProvider = this.matchesInputSource(source, true) && this.#canSendInput(true)
      const needsDirectory = implicit || (id !== undefined && preserveRuntimeProvider(id))
      replay.inputAllowed = sameProvider && !needsDirectory
      if (sameProvider && needsDirectory && this.#options.checkReplayProvider) {
        const controller = this.#requestController()
        replay.inputCheck = controller
        const check = this.#options.checkReplayProvider(
          implicit ? undefined : id ?? undefined, controller.signal, editRevision, source.savedId,
        )
        void check.catch(() => undefined).then(verified => {
          this.#requests.delete(controller)
          if (controller.signal.aborted || stream.replay !== replay) return
          replay.inputCheck = undefined
          replay.inputAllowed = verified === id && this.matchesInputSource(source, true)
          // Re-read the outbox: an acknowledgement can arrive during the directory read.
          this.#finishReplay()
        })
        return
      }
    }
    const { cack } = replay
    const failed = stream.failedApproval
    if (failed?.cseq !== undefined)
      this.#approvals.releaseUndelivered(failed.kind, failed.requestId, failed.cseq, cack, failed.requestInstanceId)
    stream.failedApproval = undefined
    stream.replay = undefined
    let undelivered = false
    for (const item of queued) {
      if (item.cseq === this.#firstTask?.cseq) {
        this.#outbox.drop(item.cseq)
        const { id } = this.#firstTask
        if (this.state.items.some(user => user.id === id && user.pending)) undelivered = true
        continue
      }
      // A run can span several turns. Even an unacknowledged guide may already have missed its turn.
      if (item.message.type === 'user_message' && item.message.guideId) {
        this.#outbox.drop(item.cseq)
        if (this.#guide?.guideId === item.message.guideId) undelivered = true
        continue
      }
      if (input && item.cseq === input.cseq && replay.inputAllowed === false) {
        this.#rejectInput(input)
        continue
      }
      if (item.target !== runtimeTarget(this.state) || !runtimeAllows(this.state.antigravity, item.message) ||
          (item.message.type === 'user_message' && !this.#canSendInput(true))) {
        this.#outbox.drop(item.cseq)
        if (item.message.type === 'user_message') undelivered = true
        continue
      }
      if (!this.#approvals.canSend(this.state, item.message, item.cseq)) {
        this.#outbox.drop(item.cseq)
        continue
      }
      if (item.resends >= MAX_COMMAND_RESENDS) {
        this.#outbox.drop(item.cseq)
        if (item.message.type === 'user_message') undelivered = true
        else this.#releaseExhaustedApproval(item.message, item.cseq, cack)
        continue
      }
      try {
        this.#socket.send(item.text)
        this.#outbox.resent(item.cseq)
      } catch {
        this.#disconnect()
        return
      }
    }
    if (undelivered) {
      this.#markUndelivered()
      // 乐观显示的「运行中」可能并不存在：请电脑报一次这段会话的真实状态。
      try {
        this.#socket.send(JSON.stringify({ type: 'sync_state' }))
      } catch {
        /* The heartbeat notices a dead socket. */
      }
    }
    this.#timers.clear(this.#syncTimer)
    this.#syncTimer = undefined
    if (this.connection !== 'resuming') {
      // A live migration replaces the socket without changing the connection state.
      this.#options.onStreamMoved?.()
      this.#afterReady()
      return
    }
    this.#retries = 0
    this.#publish({ ...this.state, connected: true })
    this.#setConnection('ready')
    // 断线时排好的对账跟着连接一起取消了：这一轮的实时内容还没换成已保存的记录，重新排一次。
    if (
      !this.state.turnActive &&
      this.state.items.some(
        (item) =>
          item.id.startsWith('live:') && item.type !== 'error' && item.delivery !== 'uncertain'
      )
    )
      this.#scheduleReconcile()
    this.#afterReady()
  }
  /** 换到新路：新连接先被电脑接上，旧连接才让出来。返回 false 表示现在换不了。 */
  #beginMigration() {
    const stream = this.#stream
    if (
      this.#migration ||
      this.connection !== 'ready' ||
      !this.#streamActive() ||
      !stream?.synced ||
      !stream.epoch ||
      stream.replay !== undefined ||
      this.#socket?.readyState !== 1
    )
      return false
    const generation = this.#generation
    const ack = stream.lastSeq
    let socket: SocketLike
    try {
      socket = this.#createSocket({ id: stream.id, resume: { epoch: stream.epoch, ack } })
    } catch {
      // 新路这时建不起来：继续用旧连接，不再反复试。
      return true
    }
    this.#migrateWanted = false
    const migration: { socket: SocketLike; ack: number; timer?: unknown } = { socket, ack }
    this.#migration = migration
    const abandon = () => {
      if (this.#migration !== migration) return
      this.#dropMigration()
      // 电脑已经把流交给了新连接（旧连接收到了 4000），新连接却没成：这才按断线处理。
      if (this.#socket?.readyState !== 1) this.#disconnect(true)
    }
    socket.onmessage = ({ data }) => {
      if (!this.#valid(generation) || this.#migration !== migration) return
      const frame = readStreamFrame(data)
      if (frame?.kind !== 'attached') abandon()
      else this.#moveTo(migration, frame.frame, generation)
    }
    socket.onclose = () => abandon()
    socket.onerror = () => abandon()
    migration.timer = this.#timers.set(abandon, MIGRATION_TIMEOUT_MS)
    return true
  }
  #moveTo(migration: { socket: SocketLike; timer?: unknown }, attached: StreamAttached, generation: number) {
    const stream = this.#stream!
    this.#timers.clear(migration.timer)
    this.#migration = undefined
    const socket = migration.socket
    stream.epoch = attached.epoch
    if (!attached.resumed) {
      // 电脑那边这条流续不上了（缓冲溢出等）：和续传失败一样换新流从头对齐。
      // 电脑不为这个套接字打开会话；旧连接上的流若还在，告诉电脑不用再留。
      retire(socket)
      this.#endStream()
      stream.synced = false
      this.#connect(true)
      return
    }
    // 电脑已用 4000 关掉旧连接；旧路上还没送到的帧，新连接的补发里都有。
    if (this.#socket) retire(this.#socket)
    this.#socket = socket
    if (this.#pendingConfig?.type === 'set_runtime_config') {
      this.#clearConfigPending()
      this.#publish(this.state)
      this.#options.onError(new ApiError('连接已更换，请重新选择模型后再发送。', 0, 'CONFIG_TIMEOUT'))
    }
    // 旧连接上的 ping 不会在新连接上回 pong；这次接上本身就是刚收到的一帧。
    this.#pingsInFlight = 0
    this.#awaitingPong = false
    this.#bind(socket, generation)
    // 这次接上是电脑刚刚的答复，足以说明连接是通的：回前台的探活不必再等旧路上的 pong，
    // 心跳从新连接重新算（旧连接被顶替那一刻心跳可能正好停了）。
    this.#timers.clear(this.#probeTimer)
    this.#timers.clear(this.#heartbeatTimer)
    this.#probeTimer = undefined
    this.#heartbeat(generation)
    this.#resumed(attached)
    // 补发迟迟收不完时不能一直挡着新命令：和续传一样由同步时限兜底，重新接一次。
    if (!this.#replaying()) return
    this.#timers.clear(this.#syncTimer)
    this.#syncTimer = this.#timers.set(() => {
      if (!this.#valid(generation) || !this.#replaying()) return
      this.#syncTimedOut()
    }, SYNC_TIMEOUT_MS)
  }
  #dropMigration() {
    const migration = this.#migration
    if (!migration) return
    this.#migration = undefined
    this.#timers.clear(migration.timer)
    retire(migration.socket)
  }
  #report(error: unknown) {
    this.#options.onError(
      error instanceof Error ? error : new Error('会话同步失败')
    )
  }
}

/** 不再用的连接：先摘掉回调（之后到的关闭事件不再触发断线处理），再关掉。 */
function retire(socket: SocketLike) {
  socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
  try {
    socket.close(1000, 'Client disconnected')
  } catch {
    /* Already closed. */
  }
}
export { equivalent as equivalentChatItem }

function equivalent(a: ChatItem, b: ChatItem) {
  return (
    a.type === b.type &&
    !(b.guideId && b.awaitingReplay) &&
    matchesInputReplay(b, a.sourceMessageId) &&
    (!a.sourceMessageId || !b.sourceMessageId || a.sourceMessageId === b.sourceMessageId) &&
    a.text === b.text &&
    sameReferences(displayedSessionReferences(a), displayedSessionReferences(b)) &&
    (a.type !== 'tool' || a.toolUseId === b.toolUseId) &&
    ((!a.attachments?.length && !b.attachments?.length) || sameMaterials(a, b))
  )
}
// Older hosts replay only the command text and references.
function identifiedCommandReplay(saved: ChatItem, live: ChatItem) {
  return !!saved.commandHistory && !live.guideId &&
    live.delivery === 'confirmed' && !live.pending && !live.awaitingReplay && !!live.sourceMessageId &&
    saved.sourceMessageId === live.sourceMessageId
}
function sameMaterials(a: ChatItem, b: ChatItem) {
  if (a.attachments?.length && !b.attachments?.length && identifiedCommandReplay(a, b)) return true
  return (
    !!a.attachments?.length &&
    a.attachments.length === b.attachments?.length &&
    a.attachments.every((value, index) => {
      const other = b.attachments![index]
      return (
        value.type === other.type &&
        !!value.isDirectory === !!other.isDirectory &&
        value.data === other.data &&
        value.mimeType === other.mimeType &&
        value.path === other.path
      )
    })
  )
}
function endsWithItems(items: ChatItem[], suffix: ChatItem[]) {
  return (
    items.length >= suffix.length &&
    suffix.every((item, index) =>
      equivalent(items[items.length - suffix.length + index], item)
    )
  )
}
function compatiblePrefix(saved: ChatItem, live: ChatItem) {
  if (
    saved.type !== live.type ||
    !matchesInputReplay(live, saved.sourceMessageId) ||
    (saved.sourceMessageId && live.sourceMessageId && saved.sourceMessageId !== live.sourceMessageId) ||
    !sameReferences(displayedSessionReferences(saved), displayedSessionReferences(live)) ||
    (saved.type === 'tool' && saved.toolUseId !== live.toolUseId)
  )
    return false
  if (
    (saved.attachments?.length || live.attachments?.length) &&
    !sameMaterials(saved, live)
  )
    return false
  return saved.type === 'user'
    ? saved.text === live.text
    : live.text.startsWith(saved.text)
}
