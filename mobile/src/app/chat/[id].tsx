import { stripAgentTeamRequest } from '../../../../src/shared/agentTeamRequest'
import { matchPromptCommand } from '../../../../src/shared/promptCommand'
import { readRuntimeModes } from '../../../../src/shared/runtimeModes'
import { runtimeCatalog, serializeComposer, sessionTargets, validSessionTarget } from '../../core/composerReferences'
import { runtimeAllows, runtimeInputError, runtimeTarget } from '../../core/chatRuntime'
import { legacySourceNotice, preserveRuntimeProvider, restoredProviderKind, usesPairedProjection } from '../../core/runtimeCatalog'
import { KeyboardViewport } from '../../ui/KeyboardViewport'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AppState, FlatList, Platform, Pressable, View, type NativeScrollEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import * as Clipboard from 'expo-clipboard'
import { getRandomValues } from 'expo-crypto'
import { Text } from '../../ui/Text'
import { type } from '../../ui/palette'
import { useApp, useConnection } from '../../state/AppContext'
import { phoneId } from '../../core/localRuntime'
import { isH5, reconnectH5 } from '../../state/h5'
import { useDashboard } from '../../state/DashboardContext'
import { canIdentifyCliInput, createChatState, sameReferences, validateCliInputSize, type ChatState } from '../../core/chat'
import { ownsHumanPrompt } from '../../core/commandHistory'
import { approvalKey, selectToolApproval, takeNotificationApproval, watchToolApprovals } from '../../core/approvalHandoff'
import { ChatRecovery } from '../../core/chatRecovery'
import { setSessionArchived } from '../../core/sessionArchive'
import { ApiError, type ApiClient } from '../../core/client'
import {
  buildComposerMessage,
  editAttachment,
  editComposerCommand,
  forkTargetMessageId,
  matchesCommandTarget,
  persistedMessageId,
  sameEditMaterials,
  validateMessageSize,
  visibleMessageText,
  type EditMaterial,
} from '../../core/chatComposer'
import {
  acceptsRuntimeResponse,
  isRuntimeRequest,
  notificationPermissionResponse,
  runtimeChoices,
  runtimeMatches,
} from '../../core/chatActions'
import { firstTaskHistoryItem, matchesPendingTarget, peekPendingTask, pendingTaskDraft, takePendingTask, type PendingTask } from '../../core/pendingTask'
import { equivalentChatItem, SessionTransport, type ConnectionState, type PairedInputSource, type SocketLike } from '../../core/sessionTransport'
import { sessionHistory } from '../../core/historyCache'
import { foregroundTransitions } from '../../core/appVisibility'
import { foregroundGate } from '../../core/foregroundGate'
import { newStreamId } from '../../core/resumableStream'
import type { LinkPath } from '../../core/hostLink'
import { hostLinkFor, nativeSocketFactory, watchDeviceNetwork } from '../../state/api'
import { beginSessionMutation, takeSessionStale, watchSessionMutations, type SessionMutationState } from '../../core/sessionStale'
import {
  listCheckpoints,
  sessionPath,
  type BackgroundSnapshot,
  type BackgroundTask,
  type Checkpoint,
} from '../../core/operations'
import type { ChatItem, ClientMessage, PermissionMode, PermissionRequest, Session } from '../../core/types'
import { Approval } from '../../ui/Approval'
import { ApprovalDrafts, type ApprovalDraft } from '../../ui/decision/approvalDraft'
import { validApprovalIdentity } from '../../ui/approvalData'
import { teamLaunchNotice, teamPlanSurface, teamRuntime } from '../../core/teamPlan'
import { teamStopTarget } from '../../../../src/shared/stopTarget'
import { useTeamPlan } from '../../ui/team/useTeamPlan'
import { TeamPlanCard, type TeamWorkspace } from '../../ui/team/TeamPlanCard'
import { TeamPlanSheet } from '../../ui/team/TeamPlanSheet'
import { TeamControlSheet } from '../../ui/team/TeamControlSheet'
import { ChatComposer } from '../../ui/ChatComposer'
import { Message, type BubbleLayout } from '../../ui/Message'
import { type Model } from '../../ui/RuntimePicker'
import { AntigravitySheet, RunSheet } from '../../ui/compose/RunSheet'
import { nextChosenModel, runCapsule, runSheetReasons } from '../../ui/compose/runLogic'
import { useTeamsSetting } from '../../ui/compose/useTeamsSetting'
import { useComputerUse } from '../../core/useComputerUse'
import { teamMembersAllStopped, useSessionActivity } from '../../core/sessionActivity'
import { registerSessionSender } from '../../core/sessionSender'
import { ActivityCapsule } from '../../ui/activity/ActivityCapsule'
import { ActivitySheet } from '../../ui/activity/ActivitySheet'
import { useNow } from '../../ui/activity/useNow'
import { StatusCaption } from '../../ui/chat/StatusCaption'
import { ContextMenuHeader, ContextSheet, useContextInspection } from '../../ui/chat/ContextSheet'
import { GitSheet, useChatGit, WorkflowSheet } from '../../ui/chat/ChatDetails'
import { BrowserSheet } from '../../ui/chat/BrowserSheet'
import { browserKey } from '../../core/browserUse'
import { RuntimeToolDecision } from '../../ui/chat/RuntimeToolDecision'
import { contextSummary } from '../../ui/chat/contextUsage'
import { turnOutputTokens } from '../../core/streamRate'
import { currentStepLabel, pendingStepLabel } from '../../ui/chat/captionModel'
import { elapsedLabel } from '../../core/dashboard'
import { SessionChangesCard } from '../../ui/SessionChangesCard'
import {
  ActionMenu,
  Button,
  Callout,
  Card,
  FloatingButton,
  Icon,
  InlineError,
  Input,
  Mono,
  NavBar,
  ScreenView,
  Sheet,
  Spinner,
  Toast,
  goBack,
  useColors,
  type ActionMenuItem,
} from '../../ui/kit'
import { errorText } from '../../ui/theme'
import { buildChatRows, toggleGroupOpen, visibleChatRows, type ChatRow } from '../../ui/chat/steps'
import { StepGroup, TurnFold, type StepContext, type StepUi } from '../../ui/chat/StepGroup'
import { ToolImageLoaderContext } from '../../ui/chat/toolImageContext'
import { useSessionImages } from '../../ui/chat/useSessionImages'
import { QueuedMessages } from '../../ui/chat/QueuedMessages'
import { OlderHistoryStatus } from '../../ui/chat/OlderHistoryStatus'
import { shouldPrefetchOlder } from '../../ui/chat/olderHistory'
import {
  canFlushQueue,
  clearParkedComposer,
  composerLifetime,
  parkedComposer,
  queuePauseReason,
  saveComposerDraft,
  withdrawQueuedComposer,
  type ComposerQueueState,
  type QueuedMessage,
  type QueueGate,
} from '../../ui/chat/queue'
import { MessageMenu, type MessageAction } from '../../ui/chat/MessageMenu'
import {
  ConfirmSheet,
  EditResendSheet,
  RenameSheet,
  SelectTextSheet,
} from '../../ui/chat/sheets'
import {
  connectionLabels,
  linkPathLabels,
  contextWindow,
  displayPath,
  latestTurnCheckpoint,
  nextTurnStart,
  sessionSubtitle,
  turnMeta,
} from '../../ui/chat/session'
import { showsReconnectBanner, useConnectionNotice } from '../../ui/chat/connectionNotice'
import { simulatedPhoneChrome } from '../../ui/webChrome'

type Panel = 'menu' | 'rename' | 'delete' | 'run' | 'stop' | 'select' | 'edit' | 'activity' | 'context' | 'workflows' | 'git' | 'browser' | 'team' | null
type RewindPreview = {
  previewToken?: string
  mode?: string
  sessionId?: string
  lastUserMessageId?: string
  target: { targetUserMessageId: string; userMessageIndex?: number; userMessageCount?: number }
  conversation: { messagesRemoved: number; removedMessageIds?: string[] }
}
type EditPreview = RewindPreview & {
  sessionReferences?: ChatItem['sessionReferences']
  client: ApiClient
  epoch: number
  runtime?: ChatState['runtime']
  editRevision?: string
  team: boolean
  expectedContent: string
  text: string
  queueTarget: string
  materials?: EditMaterial[]
  promptIds?: string[]
  owner: object
  workDir?: string | null
  profile?: Session['agentProfile']
  submitted?: boolean
  retryOnly?: boolean
}
type TaskHandoff = {
  task?: PendingTask
  address?: string
  networkBaseline?: Promise<void>
  phase: 'initial' | 'history' | 'config' | 'rewind' | 'done' | 'failed'
  /** 编辑只使用独立弹层，保留输入框里的原草稿和材料。 */
  edit?: EditPreview
}

function editAttachments(edit: EditPreview) {
  return edit.materials?.map(({ attachment }) => {
    if (!attachment) throw new Error('材料内容缺失，请逐项重新选择后再发送。')
    return attachment
  }) ?? []
}

function savedPromptIds(state: ChatState) {
  const ids = new Set<string>()
  for (const item of state.items) {
    const id = item.type === 'user' && persistedMessageId(item)
    if (id) ids.add(id)
  }
  return [...ids]
}

// Loading earlier pages may extend the prefix. A new turn or a different
// retained conversation cannot receive a correction intended for this one.
function matchesMaterialHistory(edit: EditPreview, state: ChatState, rewound: boolean) {
  if (!edit.promptIds) return true
  const { targetUserMessageId, userMessageCount, userMessageIndex } = edit.target
  const cutoff = edit.promptIds.indexOf(targetUserMessageId)
  const expected = rewound ? edit.promptIds.slice(0, cutoff) : edit.promptIds
  const current = savedPromptIds(state)
  const offset = current.length - expected.length
  const total = rewound ? userMessageIndex : userMessageCount
  return cutoff >= 0 && offset >= 0 && current.length <= (total ?? expected.length) &&
    expected.every((id, index) => current[offset + index] === id)
}

function matchesMaterialReceipt(edit: EditPreview, result: RewindPreview, sessionId: string) {
  const { removedMessageIds: ids, messagesRemoved } = result.conversation
  if (!Array.isArray(ids) || !edit.promptIds || ids.length !== messagesRemoved ||
      messagesRemoved !== edit.conversation.messagesRemoved) return false
  const cutoff = edit.promptIds.indexOf(edit.target.targetUserMessageId)
  const removed = new Set(ids)
  return removed.size === ids.length &&
    ids.every(id => typeof id === 'string' && id.trim()) &&
    edit.promptIds.every((id, index) => removed.has(id) === (index >= cutoff)) &&
    (result.sessionId === undefined || result.sessionId === sessionId) &&
    (result.previewToken === undefined || result.previewToken === edit.previewToken) &&
    result.target.userMessageIndex === edit.target.userMessageIndex &&
    result.target.userMessageCount === edit.target.userMessageCount &&
    result.lastUserMessageId === edit.lastUserMessageId
}

function editOriginal(item: ChatItem) {
  if (item.type !== 'user' || item.awaitingReplay || item.isError || item.guideId ||
      (item.delivery && item.delivery !== 'confirmed')) return
  return item.attachments?.length ? item.materialEditContent : item.editableText
}

async function previewRewind(client: ApiClient, sessionId: string, targetUserMessageId: string,
  expectedContent: string, promptIds?: string[], signal?: AbortSignal): Promise<RewindPreview> {
  const preview = await client.post<RewindPreview>(
    `${sessionPath(sessionId)}/rewind`,
    { targetUserMessageId, expectedContent, dryRun: true, mode: 'conversation' },
    { signal },
  )
  if (preview?.target?.targetUserMessageId !== targetUserMessageId ||
      !Number.isSafeInteger(preview.conversation?.messagesRemoved) || preview.conversation.messagesRemoved < 1 ||
      (preview.sessionId !== undefined && preview.sessionId !== sessionId) ||
      (preview.mode !== undefined && preview.mode !== 'conversation')) {
    throw new Error('回退目标已变化，请刷新会话。')
  }
  const { previewToken, target, lastUserMessageId, conversation } = preview
  if (promptIds) {
    const { userMessageCount: count, userMessageIndex: index } = target
    const cutoff = promptIds.indexOf(targetUserMessageId)
    if (typeof previewToken !== 'string' || !previewToken.trim() || cutoff < 0 ||
        conversation.messagesRemoved < promptIds.length - cutoff ||
        (lastUserMessageId !== undefined && lastUserMessageId !== promptIds.at(-1)) ||
        ((count !== undefined || index !== undefined) &&
          (count === undefined || !Number.isSafeInteger(count) || count < promptIds.length ||
           index !== count - promptIds.length + cutoff))) {
      throw new Error('当前连接无法确认带材料的回退范围，请保留原消息。')
    }
  }
  return { previewToken, target: { ...target }, lastUserMessageId, conversation: { messagesRemoved: conversation.messagesRemoved } }
}

function chatBusy(state: ChatState) {
  return state.turnActive || state.permissions.length > 0 || state.computerUsePermissions.length > 0 ||
    state.items.some(item => item.type === 'user' && item.pending)
}

function hasUnconfirmedInput(state: ChatState) {
  return state.items.some(item => item.type === 'user' &&
    (item.pending || item.delivery === 'pending' || item.delivery === 'uncertain'))
}

function matchesEditRuntime(edit: EditPreview, live: ChatState, fallback: ChatState['runtime']) {
  const current = live.runtime ?? fallback
  return !live.antigravity && edit.editRevision === live.runtimeEditRevision &&
    (edit.runtime ? runtimeMatches(current, edit.runtime, !!edit.editRevision) : !current)
}

const firstDeliveryNotice = '连接已更换，首条消息暂未确认。请先核对会话记录，再决定是否发送。'

function cancelFirstTask(value: TaskHandoff) {
  if (!value.edit && value.phase !== 'done') value.phase = 'failed'
}

/** 离最新处（倒置列表的起点）不到这么远就算停在最新处。 */
const LATEST_SLOP = 120
// 暂停的排队项会跨页面保留，重新进入时避免复用它的编号。
let queueSeq = 0

const toggle = (set: ReadonlySet<string>, key: string) => {
  const next = new Set(set)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

export default function Chat() {
  const { id, host, notificationTap, requestId } = useLocalSearchParams<{
    id: string
    host?: string
    notificationTap?: string
    requestId?: string
  }>()
  // 不带 host 的链接（agentmates://chat/<id>）按当前电脑打开，与其他带 host 参数的页面一致；
  // 否则草稿、历史缓存和首页快照都按 undefined 取，冷启动时还会读到空快照闪退。
  const { registry } = useApp()
  const hostId = host ?? registry.selectedId ?? ''
  return (
    <ChatSession
      key={`${hostId}:${id}`}
      id={id}
      hostId={hostId}
      notificationTap={host ? notificationTap : undefined}
      notificationRequestId={requestId}
    />
  )
}

function ChatSession({
  id,
  hostId,
  notificationTap,
  notificationRequestId,
}: {
  id: string
  hostId: string
  notificationTap?: string
  notificationRequestId?: string
}) {
  const { client, host, credential, error: connectionError } = useConnection(hostId)
  const {
    drafts, startPhone, phoneBusy, phoneError, phoneProject, phoneInstance, registry, workspaceAvailable,
    ready: loadedRegistry, error: registryError,
  } = useApp()
  const local = hostId === phoneId
  const colors = useColors()
  const insets = useSafeAreaInsets()
  const draftKey = `${hostId}:${id}`
  const native = drafts.native?.(hostId)
  const stored = native?.get(draftKey)
  const first = stored?.sessionId === id ? stored : undefined
  const loadingFirst = useRef(!!native && !native.ready)
  const [draftOwner] = useState(() => composerLifetime(hostId))
  const deleted = useRef(false)
  const mutating = useRef<'writing' | 'pending' | 'changed' | undefined>(undefined)
  const retiredInputs = useRef<ChatItem[]>([])
  const deleteTarget = useRef<ApiClient | null>(null)
  const [initialTask] = useState(() => peekPendingTask(hostId, id))
  const handoff = useRef<TaskHandoff>({ phase: 'initial', address: host?.url })
  const [composer, setComposer] = useState<ComposerQueueState>(() => {
    const initial = initialTask && pendingTaskDraft(initialTask)
    const parked = initialTask ? undefined : parkedComposer(draftKey)
    const draft = initial?.text ?? drafts.get(draftKey) ?? ''
    const selectedCommand = matchPromptCommand(draft, initialTask?.selectedCommand ?? parked?.selectedCommand)
    return {
      draft, selectedCommand,
      commandTarget: selectedCommand && (initialTask?.target ?? parked?.commandTarget),
      attachments: initialTask?.attachments ?? parked?.attachments ?? [],
      references: initialTask?.references ?? parked?.references ?? [],
      team: initial?.team ?? parked?.team ?? false,
      queue: parked?.queue ?? [],
    }
  })
  const { draft, attachments, references = [], team, queue } = composer
  const leaving = useRef(composer)
  // A warm chat may already hold a follow-up while the first turn still awaits its receipt.
  const slot = parkedComposer(draftKey)
  const firstSlot = useRef(slot)
  const firstRecord = useRef(first)
  const ownsSlot = !first || slot?.firstDraft === first || (first.missing && !slot && !draft)
  const firstEditor = useRef(initialTask || ownsSlot ? composer : undefined)
  const submittedFirst = useRef<{ id: string; record: NonNullable<typeof first> } | undefined>(undefined)
  const firstDelivery = useRef<{
    item: ChatItem
    submitted: ComposerQueueState
    phase: 'pending' | 'restored' | 'replaced'
  } | undefined>(undefined)
  const focused = useRef(false)
  // 在模型弹层里选过的模型：用它的显示名和上下文大小，其余时候只有模型 id。
  const [chosenModel, setChosenModel] = useState<Model | null>(null)
  const [loaded, setState] = useState<ChatState & {
    owner?: ApiClient
    retiredInputs?: ChatItem[]
    taskNotifications?: unknown[]
    approval?: NonNullable<ReturnType<typeof selectToolApproval>> & { draft: ApprovalDraft }
  }>(() => createChatState(id))
  const state: typeof loaded = loaded.owner && loaded.owner !== client ? createChatState(id) : loaded
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  // 续传、换路接回不重读历史和检查点。
  const [syncEpoch, setSyncEpoch] = useState(0)
  const [runtimeRefresh, setRuntimeRefresh] = useState(0)
  const [workbench, setWorkbench] = useState<{ client: ApiClient; epoch: number; legacyPair: boolean }>()
  const connectionEpoch = useRef(0)
  const replayCheck = useRef<{
    id: string | undefined
    liveId?: string
    epoch: number
    provider: Awaited<ReturnType<typeof restoredProviderKind>>
  } | undefined>(undefined)
  // 连着失败的建连次数：两次就不再等满十秒才提示。
  const [failures, setFailures] = useState(0)
  const [session, setSession] = useState<Session | null>(null)
  const toolImages = useSessionImages(client, id, session?.workDir)
  const [error, setError] = useState('')
  const [recoveryError, setRecoveryError] = useState('')
  const [notice, setNotice] = useState('')
  const [panel, setPanel] = useState<Panel>(null)
  const [browserSelection, setBrowserSelection] = useState<string>()
  const [sheetError, setSheetError] = useState('')
  const [titleDraft, setTitleDraft] = useState('')
  const [working, setWorking] = useState(false)
  const [selected, setSelected] = useState<{ item: ChatItem; layout: BubbleLayout } | null>(null)
  const [menuBusy, setMenuBusy] = useState<'edit' | 'fork' | null>(null)
  const [completedReplies] = useState(() => new WeakSet<ChatItem>())
  const activeMenu = useRef<{ selection: NonNullable<typeof selected>; request?: AbortController } | undefined>(undefined)
  const dismissMessageMenu = useCallback(() => {
    const menu = activeMenu.current
    if (!menu) return
    activeMenu.current = undefined
    if (menu.request) {
      menu.request.abort()
      setMenuBusy(null)
    }
    setSelected(null)
  }, [])
  const [selectText, setSelectText] = useState('')
  const [rewindPreview, setRewindPreview] = useState<EditPreview | null>(null)
  const editText = rewindPreview?.text ?? ''
  const editInstance = local ? phoneInstance : undefined
  const editOwner = useMemo(() => ({
    client, hostId: registry.selectedId, instance: editInstance,
  }), [client, registry.selectedId, editInstance])
  const currentEditOwner = useRef(editOwner)
  const editRequest = useRef<{
    controller: AbortController
    picking: boolean
    parkOnReturn: boolean
  } | undefined>(undefined)
  const [checkingEdit, setCheckingEdit] = useState(false)
  // 每次预览只能提交一次，旧的点击回调也不能再次回退。
  const activeEdit = useRef<EditPreview | undefined>(undefined)
  const [revision, setRevision] = useState(0)
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [olderFailed, setOlderFailed] = useState(false)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  // 停在最新处附近：这时不开「保持阅读位置」，新内容由倒置列表自然贴底。
  const [atLatest, setAtLatest] = useState(true)
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([])
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([])
  const [ui, setUi] = useState<StepUi>(() => ({ expanded: new Set(), open: new Set(), closed: new Set(), revealed: new Set() }))
  const [turnClock, setTurnClock] = useState<{ startedAt?: number; endedAt?: number; live?: boolean }>({})
  // 进页面时已经在跑的一轮，用电脑给的开始时间，和首页一致。
  const { snapshot: dashboard, holdActivityScope, refresh: refreshDashboard } = useDashboard()
  // 聊天页只用到运行状态；聚焦期间不再反复拉整份会话列表，把隧道留给聊天。
  useFocusEffect(useCallback(() => holdActivityScope(), [holdActivityScope]))
  const liveActivity =
    dashboard?.hostId === hostId ? dashboard.activity.find((item) => item.id === id) : undefined
  const serverTurnStart =
    liveActivity && ['running', 'waiting'].includes(liveActivity.activityState)
      ? liveActivity.startedAt
      : undefined
  const clockRef = useRef<{ active: boolean; startedAt?: number; live: boolean } | undefined>(undefined)
  const connectionRef = useRef<ConnectionState>('connecting')
  // 远程电脑的连接路径：经 Cloudflare，还是已升级成直连。
  const [linkPath, setLinkPath] = useState<LinkPath | null>(null)
  const transport = useRef<SessionTransport | null>(null)
  const releaseTransport = useRef<(() => void) | undefined>(undefined)
  // 消息流是倒置列表：offset 0 就是最新处。打开会话、键盘弹起、输入框变高、流式输出变长时
  // 由原生保持在底部，不需要 JS 算位置补滚动（那样会和原生尺寸变化赛跑，滚不到底）。
  const list = useRef<FlatList<ChatRow>>(null)
  // 离最新处的距离，以及列表可视高度和内容高度：决定什么时候提前往前翻。
  const scrollMetrics = useRef({ offset: 0 })
  const listSize = useRef({ viewport: 0, content: 0 })
  const olderInFlight = useRef(false)
  const olderFailedRef = useRef(false)
  // 一次拖动里连续自动翻了几批，见 shouldPrefetchOlder。
  const autoBatches = useRef(0)
  const notification = useRef<ReturnType<typeof takeNotificationApproval>>(undefined)
  const onNotificationFocus = useRef<(() => void) | undefined>(undefined)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(true)
  const replaceComposer = useCallback((next: ComposerQueueState) => {
    if (firstDelivery.current?.phase === 'replaced')
      setNotice(previous => previous === firstDeliveryNotice ? '' : previous)
    firstDelivery.current = undefined
    leaving.current = next
    if (mounted.current) setComposer(next)
  }, [])
  const saveDraft = useCallback((next: ComposerQueueState) => {
    const firstDraft = firstEditor.current === next ? firstRecord.current : undefined
    saveComposerDraft(draftKey, { ...next, firstDraft }, drafts)
    if (firstDraft) firstSlot.current = parkedComposer(draftKey)
  }, [draftKey, drafts])
  function changeDraft(changes: Partial<ComposerQueueState>, firstAction?: 'edit' | 'restore') {
    if (!mounted.current || draftOwner.aborted || deleted.current) return
    const original = firstAction && firstRecord.current
    if (original && native?.get(draftKey) !== original) return
    cancelFirstTask(handoff.current)
    const next = { ...leaving.current, ...changes }
    if (original && firstAction === 'edit') firstRecord.current = native?.editSession(draftKey, original, next)
    if (original || firstAction === 'restore') firstEditor.current = next
    replaceComposer(next)
    saveDraft(next)
  }
  function editDraft(changes: Partial<ComposerQueueState>) {
    // A later follow-up must not replace the outstanding first delivery.
    changeDraft(changes, leaving.current === firstEditor.current ? 'edit' : undefined)
  }
  function restoreFirst(submitted: ComposerQueueState) {
    native?.defer(firstRecord.current?.creation)
    changeDraft(submitted, 'restore')
  }
  const ready = connection === 'ready'
  const workbenchClient = ready && workbench?.client === client ? client : null
  const workbenchEpoch = workbench?.epoch ?? 0
  function ownsFirst(record: typeof first) {
    return !!record && firstRecord.current === record && native?.get(draftKey) === record &&
      record.sessionId === id && !!workbenchClient && session?.id === id && workbenchEpoch === connectionEpoch.current &&
      (!record.sessionDir || record.sessionDir === session.workDir) && (!local || record.creation?.instanceId === phoneInstance)
  }
  function sendFirst(
    send: (channel: SessionTransport, onRejected: () => void) => boolean,
    queued?: QueuedMessage,
  ) {
    const channel = transport.current
    if (!channel || (queued && !ownsFirst(queued.firstDraft))) return false
    const submitted = queued ? {
      draft: queued.firstDraft?.draft ?? queued.text, attachments: queued.attachments,
      references: queued.references, team: queued.team,
      queue: leaving.current.queue.filter(item => item !== queued),
    } : leaving.current
    let cleared: ComposerQueueState | undefined
    const onRejected = () => {
      if (transport.current !== channel || draftOwner.aborted || deleted.current) return
      const attempt = submittedFirst.current
      if (attempt) {
        if (attempt.id !== item?.id || attempt.record !== firstRecord.current) return
        const record = native?.setReplayUuid(draftKey, attempt.record, undefined)
        if (!record) return
        firstRecord.current = record
        submittedFirst.current = undefined
      }
      if (leaving.current === cleared) restoreFirst(submitted)
    }
    if (!send(channel, onRejected)) return false
    const item = channel.state.items.at(-1)
    if (queued) removeQueued(queued.id)
    else clearDraft()
    if (item?.type !== 'user' || !item.pending) return true
    if (firstRecord.current) {
      // An explicit retry starts a new attempt, even when its text has not changed.
      const record = native?.setReplayUuid(draftKey, firstRecord.current, undefined)
      if (record) {
        firstRecord.current = record
        submittedFirst.current = { id: item.id, record }
      }
    }
    const next = leaving.current
    // The receipt still owns the saved first draft when the user is composing a follow-up.
    if (queued && (next.draft || next.team || next.attachments.length || next.references?.length)) return true
    cleared = next
    firstEditor.current = submitted
    firstDelivery.current = { item, submitted, phase: 'pending' }
    return true
  }
  useLayoutEffect(() => {
    // Deep links can mount the chat before the device credential and private drafts are loaded.
    if (!loadingFirst.current || !native?.ready || draftOwner.aborted) return
    loadingFirst.current = false
    if (!first || initialTask || !ownsSlot || leaving.current !== firstEditor.current || deleted.current) return
    const { draft, attachments, references, team } = first
    const next = { draft, attachments, references, team, queue: [] }
    firstRecord.current = first
    firstSlot.current = parkedComposer(draftKey)
    firstEditor.current = next
    replaceComposer(next)
  }, [client, native, draftKey, draftOwner, first, initialTask, ownsSlot, replaceComposer])
  function clearDraft(nextQueue = leaving.current.queue) {
    changeDraft({
      draft: '', selectedCommand: undefined, commandTarget: undefined,
      attachments: [], references: [], team: false, queue: nextQueue,
    })
  }
  const recoverEdit = useCallback(() => {
    const { edit } = handoff.current
    if (!edit || draftOwner.aborted || deleted.current) return
    // 先撤销交接，迟到的回执、重读和重复收起都不能再消费这份编辑。
    handoff.current = { phase: 'done' }
    activeEdit.current = undefined
    if (mounted.current) {
      setRewindPreview(null)
      setPanel(current => current === 'edit' ? null : current)
    }
    const { text, team } = edit
    const attachments = editAttachments(edit)
    if (!text.trim() && !attachments.length) return
    const message = buildComposerMessage(text, attachments, team, edit.sessionReferences)
    const item: QueuedMessage = {
      id: `queued-${++queueSeq}`, target: edit.queueTarget, pausedFor: edit.client,
      text, attachments, team, message,
      references: message.sessionReferences?.map(({ sessionId }) => ({
        kind: 'session', hostId, id: sessionId, name: sessionId, displayName: sessionId, description: '', modelText: '',
      })),
    }
    const current = leaving.current
    const next = { ...current, queue: [...current.queue, item] }
    if (firstEditor.current === current && firstRecord.current) firstEditor.current = next
    replaceComposer(next)
    saveDraft(next)
  }, [draftOwner, hostId, replaceComposer, saveDraft])
  function beginEditRequest(picking = false) {
    const request = { controller: new AbortController(), picking, parkOnReturn: false }
    editRequest.current = request
    setCheckingEdit(true)
    setSheetError('')
    return request
  }
  const cancelEditRequest = useCallback(() => {
    if (!editRequest.current) return
    editRequest.current.controller.abort()
    editRequest.current = undefined
    if (mounted.current) setCheckingEdit(false)
  }, [])
  useLayoutEffect(() => {
    const changed = currentEditOwner.current !== editOwner
    currentEditOwner.current = editOwner
    const { edit, phase } = handoff.current
    if (changed && edit && edit.owner !== editOwner) {
      // A reconnect can replace the client after rewind succeeded. Keep the
      // submitted correction visible on the same computer, without replay.
      if (phase === 'initial' && !local && edit.client.host === client?.host && registry.selectedId === hostId) {
        handoff.current.phase = 'failed'
        setSheetError('连接已变化，修改内容未发送。请核对会话。')
      } else {
        recoverEdit()
      }
    }
    return cancelEditRequest
  }, [editOwner, client, registry.selectedId, hostId, local, cancelEditRequest, recoverEdit])
  const suspendHandoff = useEffectEvent(() => {
    cancelFirstTask(handoff.current)
    // A native picker can pause this very socket. The rejected draft is
    // already local. Park it with the user's final selection on return.
    if (editRequest.current?.picking && handoff.current.edit?.retryOnly) {
      editRequest.current.parkOnReturn = true
      return
    }
    if (!editRequest.current?.picking) cancelEditRequest()
    recoverEdit()
  })
  const checkFirstDelivery = useEffectEvent((value?: ChatState) => {
    if (firstRecord.current && native?.get(draftKey) !== firstRecord.current) {
      firstDelivery.current = undefined
      submittedFirst.current = undefined
      return
    }
    // Temporary input IDs are scoped to this transport. A replacement must prove delivery from history.
    const submitted = submittedFirst.current
    const receipt = firstDelivery.current
    if (!value) {
      submittedFirst.current = undefined
      if (submitted && submitted.record === firstRecord.current && !draftOwner.aborted && !deleted.current) {
        native?.defer(submitted.record.creation)
        // Unmount can precede transport cleanup. Make the unresolved first draft reachable on a warm reopen.
        if (!mounted.current && receipt?.phase === 'pending' && !drafts.get(draftKey) && !parkedComposer(draftKey))
          saveComposerDraft(draftKey, { ...receipt.submitted, firstDraft: submitted.record }, drafts)
      }
    } else if (submitted && submitted.record === firstRecord.current && !draftOwner.aborted && !deleted.current) {
      const item = value.items.findLast(entry => entry.id === submitted.id)
      // Only SessionTransport's targeted thinking frame binds this input to its server turn.
      if (item?.expectedReplayUuid && !submitted.record.expectedReplayUuid) {
        const record = native?.setReplayUuid(draftKey, submitted.record, item.expectedReplayUuid)
        if (record) {
          submitted.record = record
          firstRecord.current = record
        }
      }
      if (item?.delivery === 'confirmed' && !item.pending && !item.awaitingReplay &&
          submitted.record.expectedReplayUuid && submitted.record.expectedReplayUuid === item.sourceMessageId) {
        native?.clear(draftKey, submitted.record)
        if (firstRecord.current === submitted.record) firstRecord.current = undefined
        submittedFirst.current = undefined
      }
    }
    if (!receipt || !mounted.current || draftOwner.aborted || deleted.current) return
    if (!value) {
      if (receipt.phase === 'pending') restoreFirst(receipt.submitted)
      firstDelivery.current = { ...receipt, phase: 'replaced' }
      setNotice(firstDeliveryNotice)
      return
    }
    // A durable draft must pass the same session, history and material checks as a cold launch.
    if (receipt.phase === 'replaced') {
      const uuid = receipt.item.expectedReplayUuid
      if (!firstRecord.current && uuid && value.items.some(item => item.sourceMessageId === uuid &&
          !item.pending && !item.awaitingReplay && item.delivery !== 'uncertain' && equivalentChatItem(item, receipt.item)))
        clearDraft()
      return
    }
    const item = value.items.findLast(item => item.id === receipt.item.id)
    if (item?.pending) {
      receipt.item = item
      return
    }
    // 服务端拒绝会解除 pending，但这条本地消息仍在等回放确认。
    if (item?.delivery === 'uncertain' || (item?.awaitingReplay && value.error) ||
        (firstRecord.current && item?.delivery === 'confirmed' && !item.awaitingReplay)) {
      if (receipt.phase === 'pending') {
        restoreFirst(receipt.submitted)
        firstDelivery.current = { ...receipt, phase: 'restored' }
      }
      return
    }
    if (item?.awaitingReplay) return
    firstDelivery.current = undefined
    if (receipt.phase === 'restored' && item?.delivery === 'confirmed') clearDraft()
  })
  useEffect(() => {
    if (!initialTask || draftOwner.aborted || deleted.current) return
    if (takePendingTask(hostId, id, initialTask)) {
      handoff.current.task = initialTask
      saveDraft(leaving.current)
    }
  }, [initialTask, draftOwner, hostId, id, saveDraft])
  useEffect(() => {
    if (connectionError || handoff.current.address !== host?.url) cancelFirstTask(handoff.current)
  }, [connectionError, host?.url])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // 隐藏页面可能保留 ref。只有 Strict Mode 同步重装 effect 时仍属于本次点击。
      if (notification.current) queueMicrotask(() => {
        if (!mounted.current) notification.current = undefined
      })
      clearTimeout(noticeTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!notificationTap) return
    const tap = notification.current ??= takeNotificationApproval(notificationTap)
    if (tap && (tap.hostId !== hostId || tap.sessionId !== id || tap.requestId !== notificationRequestId))
      notification.current = undefined
    return () => {
      if (mounted.current) notification.current = undefined
    }
  }, [notificationTap, hostId, id, notificationRequestId])
  const selectedId = notificationTap && registry.selectedId
  const registryReady = notificationTap && loadedRegistry && !registryError &&
    !(local && selectedId === phoneId && phoneBusy && !host)
  useEffect(() => {
    if (!registryReady) return
    if (!host || connectionError) notification.current = undefined
    return () => {
      if (mounted.current) notification.current = undefined
    }
  }, [registryReady, host, selectedId, connectionError])

  const registration = useRef<ReturnType<typeof registerSessionSender> | undefined>(undefined)
  const activeApproval = useRef<typeof loaded.approval>(undefined)
  const [approvalDrafts] = useState(() => new ApprovalDrafts())
  /** 会话记录在别处被改写（回退）后，丢掉本地状态、重新连接并读取历史。 */
  const reloadSession = useCallback(() => {
    sessionHistory.forget(hostId, id)
    setState(createChatState(id))
    setSession(null)
    setUi({ expanded: new Set(), open: new Set(), closed: new Set(), revealed: new Set() })
    setConnection('connecting')
    connectionRef.current = 'connecting'
    clockRef.current = undefined
    setTurnClock({})
    setCheckpoints([])
    setRevision((value) => value + 1)
  }, [hostId, id])
  function retireForMutation(origin: ApiClient) {
    cancelFirstTask(handoff.current)
    // 先替换队首，已安排的微任务和重读后的空闲状态都不能再续发旧输入。
    const pending = leaving.current.queue
    if (pending.some(item => !item.pausedFor)) {
      changeDraft({ queue: pending.map(item => item.pausedFor ? item : { ...item, pausedFor: origin }) })
    }
    const channel = transport.current
    if (!channel) return
    // 首发提交时已清空草稿。另一页后来存入的文字或材料不能被旧页面的清理回调覆盖。
    if (firstDelivery.current?.phase === 'pending' && (drafts.get(draftKey) || parkedComposer(draftKey))) {
      firstDelivery.current = undefined
    }
    // 只保留待核对的气泡和材料。首发有空位时由 checkFirstDelivery 单独恢复。
    const uncertain = channel.state.items.filter(item => item.type === 'user' &&
      (item.delivery === 'pending' || item.delivery === 'uncertain') && firstDelivery.current?.item.id !== item.id)
    retiredInputs.current = [...retiredInputs.current, ...uncertain.map(item => ({
      ...item, id: `live:retired:${revision}:${item.id}`, pending: false, delivery: 'uncertain' as const,
    }))]
    // The editor still needs the original channel identity and background/network cancellation until its receipt.
    if (mutating.current === 'writing') channel.dispose()
    else releaseTransport.current?.()
  }
  const refreshChangedSession = useCallback(() => {
    if (!client || deleted.current || mutating.current === 'pending' || mutating.current === 'writing') return
    // Each covered route needs a fresh stream even if a sibling consumed the shared marker.
    if (!takeSessionStale(hostId, id, client) && mutating.current !== 'changed') return
    mutating.current = undefined
    reloadSession()
    setNotice('会话可能已变化，正在重新读取记录。')
  }, [hostId, id, client, reloadSession])
  const onSessionMutation = useEffectEvent((state: SessionMutationState) => {
    if (!client || draftOwner.aborted || deleted.current) return
    if (state === 'pending') {
      // The writer owns its receipt. A second write invalidates an edit still awaiting that receipt.
      if (mutating.current === 'writing') {
        recoverEdit()
        return
      }
      if (mutating.current === 'pending') return
      mutating.current = 'pending'
      notification.current = undefined
      deleteTarget.current = null
      setPanel(current => current === 'delete' ? null : current)
      connectionEpoch.current++
      connectionRef.current = 'offline'
      setConnection('offline')
      recoverEdit()
      retireForMutation(client)
      return
    }
    if (mutating.current !== 'pending') return
    if (state === 'deleted') {
      deleted.current = true
      if (focused.current) goBack()
      return
    }
    mutating.current = 'changed'
    if (focused.current) refreshChangedSession()
  })
  useLayoutEffect(() => {
    if (!client) return
    const stop = watchSessionMutations(client, id, state => onSessionMutation(state))
    return () => {
      stop()
      deleteTarget.current = null
      setPanel(current => current === 'delete' ? null : current)
      retiredInputs.current = []
      if (mutating.current !== 'writing') mutating.current = undefined
    }
  }, [client, id])
  // 队长提交团队后只有人确认才会开工：手机上也要能处理。和桌面端一样放在输入框上方，
  // 不占输入框——追加成员时原有成员还在跑，用户仍要能停止、能和队长说话。
  const teamPlan = useTeamPlan({
    client,
    sessionId: id,
    ready,
    signal: JSON.stringify([state.teamPlanSignal, state.permissions.map(approvalKey)]),
    inspecting: panel === 'team',
    turnActive: state.turnActive,
  })
  const refreshStopTarget = useEffectEvent(() => { void teamPlan.reload() })
  useEffect(() => {
    // An H5 page authenticated by its cookie or loopback address has credential ''.
    if (!client || credential === undefined || deleted.current || mutating.current === 'pending' || mutating.current === 'changed') return
    let alive = true
    let requests: ChatState['permissions'] | undefined
    // 同一请求离开后再显示、重连或明确拒绝后，都需要用户在当前卡片重新选择。
    function selectApproval(value: ChatState) {
      if (requests !== value.permissions) {
        requests = value.permissions
        approvalDrafts.reconcile(requests)
      }
      const next = selectToolApproval(hostId, value)
      const previous = activeApproval.current
      if (previous?.request !== next?.request || previous?.index !== next?.index || previous?.waiting !== next?.waiting)
        activeApproval.current = next && { ...next, draft: approvalDrafts.forRequest(next.request) }
      return activeApproval.current
    }
    function refreshApproval() {
      const approval = selectApproval(channel.state)
      setState(previous => previous.approval === approval ? previous : { ...previous, approval })
    }
    /** 本轮起止时间只在收到状态时记录：亲眼看到开始用本地时间，否则用消息时间。 */
    function trackTurn(value: ChatState) {
      const previous = clockRef.current
      const now = Date.now()
      const lastUser = value.items.findLast((item) => item.type === 'user')
      const startedAt = nextTurnStart({
        previous,
        active: value.turnActive,
        lastUserTimestamp: lastUser?.timestamp,
        now,
      })
      clockRef.current = {
        active: value.turnActive,
        startedAt,
        live: connectionRef.current === 'ready',
      }
      if (previous?.active === value.turnActive && previous?.startedAt === startedAt) return
      // 本页亲眼看到这一轮开始（连着线、从空闲变成运行）时本地时间最准；
      // 进页面时已经在跑的一轮才借用电脑给的开始时间。
      if (value.turnActive)
        setTurnClock({ startedAt, live: !!previous && !previous.active && previous.live })
      else if (previous?.active)
        setTurnClock({ startedAt: previous.startedAt, endedAt: now })
    }
    const recovery = new ChatRecovery({
      loadSummary: (signal) =>
        client.get<Session>(`/api/sessions/${encodeURIComponent(id)}/summary`, { signal }),
      onSummary: (value) => {
        if (alive) setSession(value)
      },
      onConnectionError: (message, summaryFailed) => {
        if (!alive) return
        if (summaryFailed) suspendHandoff()
        setRecoveryError(message)
      },
      onBusinessError: (value) => {
        if (!alive) return
        setError(value.message)
        if (value instanceof ApiError && value.code === 'STOP_TARGET_CHANGED') refreshStopTarget()
      },
    })
    const link = credential ? hostLinkFor(client.host, credential) : undefined
    let pendingRequest: string | undefined
    let wasRunning = false
    let previousState: ChatState | undefined
    const refreshConnection = () => {
      if (!alive) return
      // 续传和换路会复用同一个 channel，旧确认与选模回调只属于原连接。
      registered.reconnect()
      connectionEpoch.current++
      setWorkbench({ client, epoch: connectionEpoch.current, legacyPair: !local && channel.legacyPair })
    }
    const channel = new SessionTransport({
      client,
      credential,
      sessionId: id,
      platform: Platform.OS === 'web' ? 'web' : 'native',
      history: sessionHistory.store(hostId, id),
      gate: foregroundGate,
      // 断线后接回原来的流：只补发错过的部分，不重读历史（电脑不支持时自动退回旧方式）。
      newStreamId: () =>
        newStreamId(Platform.OS === 'web' ? globalThis.crypto : { getRandomValues }),
      socketFactory: (options) =>
        Platform.OS === 'web'
          ? (new WebSocket(options.url) as unknown as SocketLike)
          : (link?.socketFactory ?? nativeSocketFactory)(options),
      onState: (value) => {
        if (alive) {
          // Only message_complete advances usageRevision, even on hosts without usage or reply UUIDs.
          if (previousState && value.usageRevision !== previousState.usageRevision) {
            for (let i = value.items.length - 1; i >= 0; i--) {
              const row = value.items[i]
              if (row.type === 'user' && !row.parentToolUseId) break
              const prior = previousState.items[i]
              if (row.type === 'assistant' && prior?.id === row.id && prior.pending && !row.pending)
                completedReplies.add(row)
            }
          }
          if (value.error?.code === 'RUNTIME_CONFIG_INVALID' && previousState?.error !== value.error)
            setRuntimeRefresh(current => current + 1)
          previousState = value
          if (local) {
            // 后台计时器可能暂停。通知跟随服务端活动列表的队首，即使卡片已切到下一条。
            const request = value.permissions[0] && approvalKey(value.permissions[0])
            if (request !== pendingRequest || (wasRunning && !value.turnActive)) refreshDashboard()
            pendingRequest = request
            wasRunning = value.turnActive
          }
          checkFirstDelivery(value)
          if (value.error) cancelFirstTask(handoff.current)
          // A new stream cannot confirm a retired input by reusing its live ID or text.
          if (retiredInputs.current.length) {
            retiredInputs.current = retiredInputs.current.filter(input => !input.expectedReplayUuid ||
              !value.items.some(item => item.sourceMessageId === input.expectedReplayUuid && equivalentChatItem(item, input)))
          }
          setState({
            ...value,
            retiredInputs: retiredInputs.current,
            owner: client,
            taskNotifications: channel.historyPage?.taskNotifications,
            approval: selectApproval(value),
          })
          setHasOlder(Boolean(channel.historyPage?.page?.nextCursor))
          trackTurn(value)
        }
      },
      onStreamMoved: refreshConnection,
      checkReplayProvider: async (id, signal, editRevision, savedId) => {
        // Ready consumes even a failed or expired check once, without starting a second read.
        const epoch = connectionEpoch.current + 1
        const check = { id: savedId ?? id, liveId: savedId ? id : undefined, epoch }
        replayCheck.current = { ...check, provider: undefined }
        const provider = await restoredProviderKind(client, check.id, undefined, signal, check.liveId)
        if (signal.aborted) return
        replayCheck.current = { ...check, provider }
        if (provider?.kind === 'ordinary' && provider.editRevision === editRevision) return id ?? provider.activeId
      },
      onConnection: (value) => {
        if (alive) {
          connectionRef.current = value
          if (value !== 'ready') replayCheck.current = undefined
          activeApproval.current = undefined
          setConnection(value)
          setSyncEpoch(channel.syncEpoch)
          setFailures(channel.failures)
          // 重新连上后，之前因为断线没翻成的可以再自动翻。
          if (value === 'ready') {
            refreshApproval()
            refreshConnection()
            olderFailedRef.current = false
            setOlderFailed(false)
          }
          recovery.onConnection(value)
          if (value === 'ready' || value === 'syncing' || value === 'connecting') return
          notification.current = undefined
          // 订阅前的历史读取失败后，退避和重试开始都会通知 reconnecting。
          if (value === 'reconnecting' && handoff.current.phase === 'history' && channel.failures === 1) return
          suspendHandoff()
        }
      },
      onError: (value) => {
        if (alive) {
          if (handoff.current.edit && handoff.current.phase === 'initial') {
            setSheetError('回退后同步失败，修改内容未发送。请核对会话。')
          }
          const waitingForHistory = handoff.current.phase === 'initial' && !handoff.current.edit &&
            connectionRef.current === 'connecting' && value instanceof ApiError &&
            value.status >= 500 && value.code === 'HISTORY_UNAVAILABLE'
          handoff.current.phase = waitingForHistory ? 'history' : 'failed'
          recovery.onTransportError(value)
        }
      },
    })
    transport.current = channel
    const stopApprovals = watchToolApprovals(hostId, id, refreshApproval)
    const registered = registerSessionSender(hostId, id, message => channel.send(message),
      request => channel.state.permissions.includes(request), client)
    registration.current = registered
    const transition = foregroundTransitions(AppState.currentState)
    let hiddenAt = AppState.currentState === 'background' ? Date.now() : undefined
    if (hiddenAt === undefined) recovery.start()
    else suspendHandoff()
    channel.start(hiddenAt !== undefined)
    const listener = AppState.addEventListener('change', (value) => {
      if (!alive) return
      const change = transition(value)
      if (change === 'left') {
        suspendHandoff()
        hiddenAt = Date.now()
        if (!local || !channel.state.turnActive) channel.pause()
      }
      if (change !== 'returned') return
      channel.resume(hiddenAt)
      hiddenAt = undefined
    })
    // 直连打通了：会话带着已看到的帧号换到新路上；直连断了由续传经 Cloudflare 接回。
    queueMicrotask(() => {
      if (alive) setLinkPath(link?.path ?? null)
    })
    const stopPath = link?.onPathChange((path) => {
      if (!alive) return
      notification.current = undefined
      setLinkPath(path)
      if (path !== 'cf') channel.migrate()
    })
    // 历史重试可能先于探活完成，切网时立即撤销自动首发。
    const stopNetwork = watchDeviceNetwork(
      () => {
        if (alive && hiddenAt === undefined) channel.resume(undefined, true)
      },
      () => {
        if (!alive) return
        notification.current = undefined
        suspendHandoff()
      }
    )
    if (handoff.current.task && !handoff.current.edit) handoff.current.networkBaseline = stopNetwork.baselineReady
    const release = () => {
      if (!alive) return
      alive = false
      replayCheck.current = undefined
      activeApproval.current = undefined
      approvalDrafts.reconcile([])
      stopApprovals()
      registered()
      registration.current = undefined
      if (mounted.current) {
        notification.current = undefined
        cancelFirstTask(handoff.current)
      }
      checkFirstDelivery()
      recovery.dispose()
      listener.remove()
      stopNetwork()
      stopPath?.()
      channel.dispose()
      if (transport.current === channel) transport.current = null
      releaseTransport.current = undefined
    }
    releaseTransport.current = release
    return release
  }, [client, credential, hostId, id, local, refreshDashboard, revision, approvalDrafts, completedReplies])

  const reconcileFirst = useEffectEvent(() => {
    if (!native || !first?.expectedReplayUuid || first.edited || first.missing ||
        firstRecord.current !== first || native.get(draftKey) !== first ||
        (!native.needsReview(first) && submittedFirst.current?.record !== first) ||
        draftOwner.aborted || deleted.current || mutating.current || !workbenchClient ||
        connectionEpoch.current !== workbenchEpoch || transport.current?.state.sessionId !== id ||
        (local && first.creation?.instanceId !== phoneInstance) ||
        session?.id !== id || (first.sessionDir && first.sessionDir !== session.workDir)) return
    const history = transport.current.historyPage
    const page = history?.page
    if (page && (page.nextCursor || page.hasMore || !page.historyComplete || page.omittedOversizedEntries || page.contentTruncated)) return
    const entry = history?.messages.find(entry => entry.id === first.expectedReplayUuid)
    if (entry && (entry.type !== 'user' || !ownsHumanPrompt(entry))) return
    const item = state.items.find(item => item.sourceMessageId === first.expectedReplayUuid && item.type === 'user')
    if (!item || item.parentToolUseId || item.teammateFrom || item.pending || item.awaitingReplay || item.guideId ||
        item.isError || (item.delivery ? item.delivery !== 'confirmed' : !entry)) return
    const expected = firstTaskHistoryItem(hostId, id, first, item)
    if (!expected || !equivalentChatItem(item, expected)) return
    native.clear(draftKey, first)
    submittedFirst.current = undefined
    firstRecord.current = undefined
    if (leaving.current === firstEditor.current && parkedComposer(draftKey) === firstSlot.current &&
        (drafts.get(draftKey) ?? '') === first.draft) clearDraft()
    else firstDelivery.current = undefined
  })
  useEffect(() => {
    reconcileFirst()
  }, [first, workbenchClient, workbenchEpoch, session, state.items])
  // An explicit host route may stay mounted while the selected computer changes.
  useLayoutEffect(() => dismissMessageMenu, [dismissMessageMenu, client, registry.selectedId, hostId, id, ready, workbenchEpoch])
  const browserAvailable = !!workbenchClient && state.browserTabs !== undefined && (!local || state.browserTabs.length > 0)
  const agy = state.antigravity
  const target = runtimeTarget(state)
  const restoring = !agy && !state.runtimeSelected && !state.requestedRuntime
  // A rejected account needs a fresh directory, but only a reconnect can rebind it.
  const rejectedAccount = state.runtimeOrdinaryProvider === false && state.error?.code === 'RUNTIME_CONFIG_INVALID'
  const pendingRuntime = !state.configPending && (state.recheckRuntime || rejectedAccount)
    ? state.requestedRuntime : undefined
  const savedId = pendingRuntime ? pendingRuntime.providerId : session?.runtimeProviderId
  const restoredModel = pendingRuntime?.modelId ?? session?.runtimeModelId
  const restoredId = (restoring || pendingRuntime) && savedId != null && preserveRuntimeProvider(savedId)
    ? savedId : undefined
  // Recheck unversioned paired choices at handoff and on each new connection.
  // A live snapshot can also arrive without a matching session summary.
  const lastUser = state.items.findLast((item) => item.type === 'user')
  const firstChoice = state.runtimeSelected || lastUser ? undefined : initialTask
  const choice = firstChoice?.runtime ?? state.runtime
  const choiceRevision = firstChoice ? firstChoice.target?.editRevision : state.runtimeEditRevision
  const projected = workbench?.legacyPair &&
    (usesPairedProjection(workbenchClient) || usesPairedProjection(initialTask?.target?.client))
  // v0.7.7 only restores a model override. Even a cold LAN connection uses
  // activeId for a provider-only summary, before we know how it projects keys.
  const implicit = !!workbench?.legacyPair && restoring && !choice && !restoredModel
  const checkPaired = !agy && workbench?.legacyPair && choiceRevision === undefined && (
    (restoring && !restoredId && !firstChoice) ||
    (projected && (restoring || !!firstChoice || state.runtimeOrdinaryProvider))
  )
  const queuedSource = queue[0]?.pairedProvider
  const recheckQueued = queuedSource && queuedSource.epoch !== workbenchEpoch &&
    state.runtimeOrdinaryProvider && !state.requestedRuntime
  const checkSnapshot = restoring && !!session && !firstChoice && !local && workbench?.legacyPair === false
  const pairedChoice = (checkSnapshot || checkPaired || recheckQueued) &&
    choice?.providerId && choice.providerId !== restoredId && preserveRuntimeProvider(choice.providerId)
    ? choice.providerId : undefined
  const liveId = restoredId ? pairedChoice : undefined
  const checkId = implicit ? undefined : restoredId ?? pairedChoice
  const checkModel = restoredId ? restoredModel : undefined
  const needsDirectory = !!checkId || implicit
  const pendingUser = state.items.some((item) => item.type === 'user' && item.pending)
  const waitingForDecision = state.permissions.length > 0 || state.computerUsePermissions.length > 0
  const workspaceMissing =
    session?.workspaceState === 'missing' ||
    session?.workspaceState === 'worktree_removed' ||
    session?.workDirExists === false
  const queueGate: QueueGate = {
    ready,
    turnActive: state.turnActive,
    waitingForDecision,
    pendingUser,
    configPending: state.configPending || !!state.requestedRuntime,
    workspaceMissing,
    lastTurnFailed: !!state.error,
    deliveryUncertain: lastUser?.delivery === 'uncertain',
  }
  const [queueRequest, setQueueRequest] = useState<{ id: string; epoch: number; action: 'send' | 'steer' }>()
  const manual = queueRequest?.epoch === workbenchEpoch && queue.some(item => item.id === queueRequest.id)
    ? queueRequest : undefined
  const [providerCheck, setProviderCheck] = useState<{
    epoch: number
    id: string | undefined
    liveId?: string
    model?: string
    request?: ChatState['runtime']
    delivery?: string | typeof queueRequest
    provider: Awaited<ReturnType<typeof restoredProviderKind>>
  }>()
  // An unversioned queue needs a fresh read at delivery, even when the socket stayed open.
  const delivery = checkPaired && providerCheck?.provider?.editRevision === undefined
    ? manual ?? (queue.length && !queue[0].pausedFor && canFlushQueue(queueGate) ? queue[0].id : undefined)
    : undefined
  const checkingProvider = needsDirectory && (providerCheck?.epoch !== workbenchEpoch ||
    providerCheck.id !== checkId || providerCheck.liveId !== liveId ||
    providerCheck.model !== checkModel || providerCheck.request !== pendingRuntime ||
    (!!delivery && delivery !== providerCheck.delivery))
  // If resume finds the previous turn still running, verify once when the queued input can actually leave.
  const waitingForTurn = checkPaired && state.turnActive && queue.length > 0 && !queue[0].pausedFor && !manual
  useEffect(() => {
    if (!workbenchClient || !checkingProvider || state.configPending || (implicit && !session)) return
    const replay = replayCheck.current
    if (waitingForTurn && replay?.epoch !== workbenchEpoch) return
    const controller = new AbortController()
    if (replay?.epoch === workbenchEpoch) replayCheck.current = undefined
    const result = replay?.epoch === workbenchEpoch && replay.id === checkId && replay.liveId === liveId
      ? Promise.resolve(replay.provider)
      : restoredProviderKind(workbenchClient, checkId, checkModel, controller.signal, liveId)
    void result
      .catch(() => undefined)
      .then(provider => {
        if (controller.signal.aborted) return
        setProviderCheck(previous => ({
          epoch: workbenchEpoch, id: checkId, liveId, model: checkModel, request: pendingRuntime, delivery,
          // A failed refresh cannot clear a known ambiguity or reuse an old approval.
          provider: provider ?? (previous && previous.id === checkId && previous.liveId === liveId &&
            previous.provider?.kind === 'ambiguous' ? previous.provider : undefined),
        }))
      })
    return () => controller.abort()
  }, [workbenchClient, workbenchEpoch, checkId, liveId, checkModel, pendingRuntime, implicit, session,
    state.configPending, checkingProvider, delivery, waitingForTurn])
  const restoredProvider = needsDirectory && !checkingProvider ? providerCheck?.provider : undefined
  const ambiguousSource = restoredProvider?.kind === 'ambiguous'
  const providerId = choice ? choice.providerId : implicit ? restoredProvider?.activeId : savedId
  const editRevision = needsDirectory && providerId === (liveId ?? checkId ?? restoredProvider?.activeId)
    ? restoredProvider?.editRevision : choiceRevision
  const revisionChanged = state.recheckRuntime && !checkingProvider &&
    (restoredProvider?.kind !== 'account' || restoredProvider.editRevision !== state.runtimeEditRevision)
  const defaultChanged = implicit && savedId !== undefined && providerId !== savedId
  const missingSummary = restoring && ((!session && !local) || (!!restoredModel && savedId === undefined))
  const unverifiedProvider = missingSummary || defaultChanged || checkId === '' ||
    (needsDirectory && restoredProvider?.kind !== 'ordinary')
  const sourceUnavailable = needsDirectory && !checkingProvider && (!restoredProvider || defaultChanged)
  queueGate.configPending ||= unverifiedProvider
  // A queued microtask or an old send button can run before the next render.
  function inputRouteChanged() {
    const live = transport.current?.state
    return workbenchEpoch !== connectionEpoch.current || state.runtime !== live?.runtime ||
      state.requestedRuntime !== live?.requestedRuntime || state.runtimeEditRevision !== live?.runtimeEditRevision
  }
  const [discovery, setDiscovery] = useState<{
    client: ApiClient
    epoch: number
    owner: ChatState['runtimeCommands']
    commands: NonNullable<ChatState['runtimeCommands']>
  }>()
  const commandOwner = agy?.needsCommands ? state.runtimeCommands : undefined
  useEffect(() => {
    if (!workbenchClient || !commandOwner) return
    const controller = new AbortController()
    workbenchClient.get<{ commands: ChatState['runtimeCommands'] }>(sessionPath(id) + '/slash-commands', { signal: controller.signal })
      .then(({ commands }) => {
        if (!controller.signal.aborted && Array.isArray(commands) &&
            transport.current?.state.runtimeCommands === commandOwner)
          setDiscovery({ client: workbenchClient, epoch: workbenchEpoch, owner: commandOwner, commands: runtimeCatalog(commands) })
      })
      .catch(() => {}) // Keep the runtime's empty catalog until the next snapshot.
    return () => controller.abort()
  }, [workbenchClient, workbenchEpoch, id, commandOwner])
  const runtimeCommands = commandOwner && discovery?.client === workbenchClient &&
    discovery.epoch === workbenchEpoch && discovery.owner === commandOwner
    ? discovery.commands : state.runtimeCommands
  const connectionNotice = useConnectionNotice(connection, failures)
  const busy = chatBusy(state)
  const lean = session?.agentProfile === 'lean'
  // Session targets travel separately. Skill and plugin instructions precede the draft in the actual prompt.
  const commandCatalog = !lean && !agy && runtimeCommands === undefined
  const selectedCommand = commandCatalog && !team && references.every(ref => ref.kind === 'session') &&
    matchesCommandTarget(composer.commandTarget, client, session?.workDir)
    ? composer.selectedCommand
    : undefined
  // A disabled team blocks this edit. Never disarm the unrelated composer draft.
  const checkTeams = rewindPreview?.team || (queue[0]?.pausedFor && queue[0].team)
  const editTeams = useTeamsSetting(checkTeams ? client : null, workbenchEpoch, false, () => {})
  const teamEditBlocked = rewindPreview?.team && runSheetReasons({ lean, teams: editTeams, local }).team
  const approval = state.approval?.request
  const approvalPosition = state.approval && { index: state.approval.index + 1, total: state.permissions.length }
  const choices = approval && runtimeChoices(state, approval)
  // The shared question form submits answers or declines. Only mount it for a matching offer.
  const runtimeCard = approval && isRuntimeRequest(approval) &&
    !(choices?.kind === 'user-input' && choices.allow && choices.deny)
  // 这一轮结束后按顺序发出排队的消息。发送失败（断线、电脑还没确认上一条）时
  // 保持排队，条件变化后再试；传输层本身也会拒绝在上一条未确认时再发。
  const queuePaused = queue[0]?.pausedFor ? '会话可能已变化，请核对记录后手动处理排队消息。'
    : queue.length ? queuePauseReason(queueGate) : ''
  function changedTarget(item: QueuedMessage) {
    if (item.target !== target ||
        (item.commandTarget && (!commandCatalog || !matchesCommandTarget(item.commandTarget, client, session?.workDir)))) return true
    if (!ready || state.configPending || item.pausedFor) return false
    if (state.requestedRuntime && !state.recheckRuntime) return true
    if (checkingProvider) return false
    if (ambiguousSource || sourceUnavailable || revisionChanged) return true
    const source = item.pairedProvider
    if (!source) return !agy && !local
    return source.id !== providerId || source.editRevision !== editRevision ||
      !transport.current?.matchesInputSource(source, source.epoch !== workbenchEpoch)
  }
  const queueTargetChanged = queue.some(item => !item.pausedFor && changedTarget(item))
  function removeQueued(itemId: string) {
    changeDraft({ queue: leaving.current.queue.filter(item => item.id !== itemId) })
  }
  /** 发出一条指令；失败原因写到调用处给的位置，同一个错误只显示一次。 */
  function dispatch(
    message: ClientMessage,
    report: (message: string) => void = setError,
    options?: Parameters<SessionTransport['send']>[1],
  ) {
    report('')
    try {
      const live = transport.current?.state
      if (live && runtimeTarget(live) !== target) {
        report('会话运行环境已变化，请核对后重试。')
        return false
      }
      const sent = transport.current?.send(message, options) ?? false
      if (!sent) report('操作还没发出。等会话同步完成，或核对当前任务状态。')
      return sent
    } catch (e) {
      report(errorText(e))
      return false
    }
  }
  function showLatest(animated = true) {
    list.current?.scrollToOffset({ offset: 0, animated })
  }
  function showNotice(text: string, transient = false) {
    clearTimeout(noticeTimer.current)
    setNotice(text)
    if (transient)
      noticeTimer.current = setTimeout(() => {
        if (mounted.current) setNotice((value) => (value === text ? '' : value))
      }, 2000)
  }
  const restoreQueue = useCallback((current: ComposerQueueState, ids?: string[]) => {
    if (draftOwner.aborted || deleted.current) return
    const restored = withdrawQueuedComposer(draftKey, current, drafts, ids)
    if (restored === current) return
    const slot = parkedComposer(draftKey)
    if (slot?.firstDraft && slot.firstDraft === firstRecord.current) {
      firstEditor.current = restored
      firstSlot.current = slot
    }
    replaceComposer(restored)
  }, [draftKey, drafts, draftOwner, replaceComposer])
  function restoreRejected(item: QueuedMessage) {
    const channel = transport.current
    return () => {
      if (!mounted.current || transport.current !== channel || draftOwner.aborted || deleted.current) return
      const current = leaving.current
      const queue = [item, ...current.queue.filter(entry => entry.id !== item.id)]
      if (item.pausedFor) {
        changeDraft({ queue })
        showNotice('这条消息未送达，已保留在暂停队列。')
        return
      }
      restoreQueue({ ...current, queue }, [item.id])
      showNotice('这条消息未送达，已退回输入框。')
    }
  }
  function dispatchQueued(item: QueuedMessage, report: (message: string) => void, action: 'auto' | 'send' | 'steer') {
    const channel = transport.current
    if (!channel || unverifiedProvider || inputRouteChanged()) return false
    const { pairedProvider } = item
    const deliver = (onRejected: () => void) => {
      if (action === 'steer') {
        const runId = state.runtimeUsage?.runId
        if (agy && (!runId || agy.state !== 'active')) return false
        const guide = agy && runId ? {
          runId,
          guideId: newStreamId(Platform.OS === 'web' ? globalThis.crypto : { getRandomValues }),
          onRejected,
        } : undefined
        if (channel.steer(item.message, guide, onRejected, !!item.firstDraft, pairedProvider)) return true
        if (guide || state.turnActive) return false
      }
      return dispatch(item.message, report, { onRejected, pairedProvider, manualFirst: !!item.firstDraft, automatic: action === 'auto' })
    }
    if (item.firstDraft) return sendFirst((_, onRejected) => deliver(onRejected), item)
    if (!deliver(restoreRejected(item))) return false
    removeQueued(item.id)
    return true
  }
  function beginMutation(origin: ApiClient) {
    mutating.current = 'writing'
    setWorking(true)
    setSheetError('')
    const channel = transport.current
    retireForMutation(origin)
    const finish = beginSessionMutation(origin, id)
    return (outcome: 'changed' | 'deleted') => {
      finish(outcome)
      mutating.current = undefined
      if (!mounted.current) return
      setWorking(false)
      if (draftOwner.aborted || channel !== transport.current || outcome === 'deleted') return
      // 另一个写入仍在等待结果，当前重读不能作为自动发送的依据。
      if (!takeSessionStale(hostId, id, origin)) recoverEdit()
      reloadSession()
    }
  }
  const flushQueue = useEffectEvent(() => {
    if (manual) {
      if (!ready || checkingProvider) return
      setQueueRequest(undefined)
      if (manual.action === 'steer') guideQueued(manual.id)
      else sendQueuedNow(manual.id)
      return
    }
    const next = queue[0]
    // A withdrawal or manual send can consume the head before this microtask runs.
    if (!next || next.pausedFor || mutating.current || deleted.current || leaving.current.queue[0] !== next ||
        queueTargetChanged || !canFlushQueue(queueGate, focused.current)) return
    if (dispatchQueued(next, () => {}, 'auto')) showLatest()
  })
  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (active) flushQueue()
    })
    return () => {
      active = false
    }
  }, [
    queue,
    manual,
    checkingProvider,
    queueTargetChanged,
    target,
    ready,
    state.turnActive,
    waitingForDecision,
    pendingUser,
    queueGate.configPending,
    workspaceMissing,
    state.error,
    lastUser?.delivery,
  ])
  useEffect(() => {
    if (!queueTargetChanged) return
    restoreQueue(leaving.current)
    queueMicrotask(() => setNotice('会话运行环境已变化，排队消息已退回输入框。'))
  }, [queueTargetChanged, restoreQueue])
  useFocusEffect(
    useCallback(() => {
      if (deleted.current) {
        goBack()
        return
      }
      focused.current = true
      onNotificationFocus.current?.()
      return () => {
        // push 工作区等页面时聊天仍挂载；失焦即停止自动续发并退回输入框。
        focused.current = false
        deleteTarget.current = null
        dismissMessageMenu()
        cancelEditRequest()
        recoverEdit()
        if (mounted.current) {
          setPanel(current => current === 'delete' ? null : current)
          notification.current = undefined
          cancelFirstTask(handoff.current)
        }
        if (leaving.current.queue.some(item => !item.pausedFor)) restoreQueue(leaving.current)
      }
    }, [dismissMessageMenu, cancelEditRequest, recoverEdit, restoreQueue])
  )
  function requestDelivery(id: string, action: 'send' | 'steer') {
    setQueueRequest(previous => previous?.epoch === workbenchEpoch && previous.id === id && previous.action === action
      ? previous : { id, epoch: workbenchEpoch, action })
  }
  function sendQueuedNow(itemId: string) {
    const item = leaving.current.queue.find((value) => value.id === itemId)
    if (!item || !queue.includes(item) || !mounted.current || mutating.current || deleted.current || draftOwner.aborted ||
        queueTargetChanged || changedTarget(item) || !ready || state.turnActive || waitingForDecision || pendingUser) return
    if (item.pausedFor) {
      if (!focused.current || !client || workbenchClient !== client || workspaceMissing ||
          connectionEpoch.current !== workbenchEpoch || !parkedComposer(draftKey)?.queue?.includes(item)) return
      if (item.pausedFor !== client && !item.pausedFor.sameConnection(client)) {
        setError('连接已变化，请回到原连接处理这条消息。')
        return
      }
      if (item.team && (lean || editTeams !== 'on')) {
        setError('请先核对当前会话的团队设置。')
        return
      }
    }
    if (dispatchQueued(item, setError, 'send')) showLatest()
  }
  /** 立即把排队消息插进正在运行的一轮；这一轮刚好结束时退回普通发送。 */
  function guideQueued(itemId: string) {
    const item = leaving.current.queue.find(value => value.id === itemId)
    const channel = transport.current
    if (!focused.current || !item || item.pausedFor || mutating.current || queueTargetChanged || item.target !== target || !channel ||
        runtimeTarget(channel.state) !== target || draftOwner.aborted || deleted.current) return
    if (dispatchQueued(item, setError, 'steer')) showLatest()
    else showNotice('现在还不能引导，等上一条确认或当前决定处理完再试。', true)
  }
  function withdrawQueued(ids?: string[]) {
    if (!mounted.current || mutating.current || (ids && queue !== leaving.current.queue)) return
    restoreQueue(leaving.current, ids)
  }
  const savedRuntime = useMemo(() => session?.runtimeModelId && session.runtimeProviderId !== undefined
    ? {
        providerId: session.runtimeProviderId, modelId: session.runtimeModelId,
        effortLevel: session.effortLevel, ...readRuntimeModes(session),
      }
    : undefined, [session])
  const runtime = agy
    ? { providerId: null, modelId: state.runtimeModelId ?? 'Antigravity', effortLevel: agy.configuration?.effort?.current }
    : state.requestedRuntime ?? (unverifiedProvider ? undefined : state.runtime) ?? savedRuntime
  function inputSource(): PairedInputSource | undefined {
    if (agy || local) return
    return {
      id: providerId, implicit, editRevision, runtime, savedId: liveId ? restoredId : undefined,
      configVersion: transport.current?.runtimeVersion, epoch: workbenchEpoch, syncEpoch,
    }
  }
  // A saved account's directory proves availability. The socket must still
  // confirm its binding before the composer or queued input can use it.
  useEffect(() => {
    const config = pendingRuntime ?? savedRuntime
    if (!ready || !restoredId || !config || checkingProvider ||
        (state.runtime && !runtimeMatches(state.runtime, config, true)) ||
        state.configPending || state.turnActive || pendingUser || waitingForDecision ||
        !session || session.archived || workspaceMissing || workbenchEpoch !== connectionEpoch.current) return
    const channel = transport.current
    if (!channel || channel.state.requestedRuntime !== pendingRuntime || channel.state.runtime !== state.runtime ||
        (pendingRuntime && !channel.state.recheckRuntime)) return
    const { task, edit, phase } = handoff.current
    if (task && phase !== 'done' && phase !== 'failed') return
    if (restoredProvider?.kind !== 'account' || revisionChanged ||
        (edit && edit.editRevision !== restoredProvider.editRevision)) return
    channel.send({ type: 'set_runtime_config', ...config }, { editRevision: restoredProvider.editRevision })
  }, [ready, restoredId, savedRuntime, checkingProvider, restoredProvider, pendingRuntime,
    state.configPending, state.turnActive, state.runtime, revisionChanged,
    pendingUser, waitingForDecision, session, workspaceMissing, workbenchEpoch])
  const knownModel = !agy && chosenModel && chosenModel.id === runtime?.modelId ? chosenModel : null
  const modelLabel = runtime ? agy?.configuration?.model?.options.find(option => option.value === runtime.modelId)?.name ||
    knownModel?.name || runtime.modelId : '选择模型'
  const permissionMode = state.permissionMode ?? (agy ? undefined : session?.permissionMode)
  const backgroundCount = state.backgroundTaskIds.length
  const title = state.title || session?.title || '会话'
  const computer = useComputerUse(local ? null : client)
  const sendRaw = useCallback((message: ClientMessage) => transport.current?.send(message) ?? false, [])
  useEffect(() => {
    const incarnationId = teamPlan.plan?.incarnationId
    const members = teamPlan.control?.members
    registration.current?.publish(client && incarnationId && members && state.permissions.length ? {
      incarnationId, members, requests: state.permissions, ready, error: state.error,
    } : undefined)
  }, [client, hostId, id, workbenchEpoch, teamPlan.plan, teamPlan.control, state.permissions, state.error, ready])
  const teamSurface = teamPlanSurface(teamPlan.plan)
  // 每份新提交的方案从底部自动弹出一次；关掉后从卡片再打开。开关放在页面上，
  // 卡片随输入框或审批切换重挂载时不会把它关掉或重复弹出。
  const reviewPlanId = teamSurface === 'review' ? teamPlan.plan?.planId : undefined
  const [teamSheet, setTeamSheet] = useState<{ planId?: string; open: boolean }>({ open: false })
  if (reviewPlanId && teamSheet.planId !== reviewPlanId) setTeamSheet({ planId: reviewPlanId, open: true })
  const teamSheetOpen = !!reviewPlanId && teamSheet.planId === reviewPlanId && teamSheet.open
  // 确认后审阅卡就消失了：顶栏下方说一句「正在启动」，顶部胶囊接着显示进度。
  const [seenPlan, setSeenPlan] = useState(teamPlan.plan)
  const [teamToast, setTeamToast] = useState('')
  if (seenPlan !== teamPlan.plan) {
    const text = teamLaunchNotice(seenPlan, teamPlan.plan)
    setSeenPlan(teamPlan.plan)
    if (text) setTeamToast(text)
  }
  useEffect(() => {
    if (!teamToast) return
    const timer = setTimeout(() => setTeamToast(''), 2600)
    return () => clearTimeout(timer)
  }, [teamToast])
  const teamLaunching =
    teamPlan.plan?.state === 'launching'
      ? (teamPlan.plan.approvedSnapshot?.members ?? teamPlan.plan.members).length
      : undefined
  const activity = useSessionActivity({
    client,
    host: { id: hostId },
    sessionId: id,
    turnActive: state.turnActive,
    backgroundTaskIds: state.backgroundTaskIds,
    live: state.subagents,
    pendingApprovals: state.permissions.length,
    workDir: session?.workDir ?? undefined,
    send: sendRaw,
    teamPlan: teamPlan.plan,
  })
  // An ordinary leader request has no worker. A conflicting owner must block even
  // a legacy card, where the server did not send a submitting flag or agentId.
  function approvalOwner(request: PermissionRequest) {
    if (!validApprovalIdentity(request)) return null
    const owners = teamPlan.control?.members.filter(member => member.requestIds.includes(request.requestId))
    if (!owners?.length) return undefined
    const [worker] = owners
    if (owners.length !== 1 || worker?.state !== 'waiting_approval') return null
    const team = activity.team
    if (team?.incarnationId && team.incarnationId === teamPlan.plan?.incarnationId) {
      const members = team.members.filter(member => member.state !== '已退出')
      const matches = members.filter(member => member.sessionId === worker.sessionId)
      if (matches.length > 1) return null
      if (request.agentId && members.some(member =>
        (member.sessionId === worker.sessionId && member.id !== request.agentId) ||
        (member.id === request.agentId && member.sessionId && member.sessionId !== worker.sessionId)
      )) return null
    }
    return JSON.stringify([teamPlan.plan?.incarnationId, worker.sessionId])
  }
  const owner = approval && approvalOwner(approval)
  // A matching team snapshot can arrive after the first countdown frame.
  // Only legacy drafts need to fall back to the session from that snapshot.
  const legacyOwner = approval?.agentId ? undefined : owner ?? undefined
  // A temporary conflict must retire callbacks even when the same owner returns.
  const binding = useMemo(() => ({ owner }), [owner])
  const currentBinding = useRef(binding)
  useEffect(() => { currentBinding.current = binding }, [binding])
  const approvalWaiting = owner === null ? '审批来源待确认，请同步会话。'
    : state.approval?.waiting === 'uncertain' || approval?.submitting ? '审批结果待确认，请同步会话。'
    : state.approval?.waiting ? '已提交，等待确认。' : undefined
  // 队长这一轮结束了、已确认的成员还在跑：停止照样要给（同桌面的 background 停止）。
  const teamWorking =
    !state.turnActive &&
    (teamPlan.plan?.state === 'launching' || teamPlan.plan?.state === 'running') &&
    !teamMembersAllStopped(activity.team)

  const plan = teamPlan.plan
  const stopTeam = teamStopTarget(plan)
  // Bind both confirmation sheets to the work the user saw, including a team with an idle lead.
  const stopKey = JSON.stringify({
    workbenchEpoch, target, turnActive: state.turnActive, turnId: state.stopTurnId, stopTeam, signal: state.teamPlanSignal,
  })
  const [confirmedStopKey, setConfirmedStopKey] = useState('')
  function stopGeneration(report = setError) {
    if (!ready || draftOwner.aborted || deleted.current) return false
    if (stopTeam && (state.stopTurnId === undefined || !state.teamStopApproval)) {
      report('当前电脑无法核对团队审批，请更新后再停止团队。')
      return false
    }
    if (state.stopTurnId === undefined) return dispatch({ type: 'stop_generation' }, report)
    if ((!state.stopTurnId && (state.turnActive || !stopTeam)) ||
        (stopTeam && (plan?.sessionId !== id || !stopTeam.incarnationId || !stopTeam.planId))) {
      report('停止目标尚未同步，请核对当前任务后重试。')
      return false
    }
    return dispatch({ type: 'stop_generation', target: { sessionId: id, turnId: state.stopTurnId, ...(stopTeam && { team: stopTeam }) } }, report)
  }

  const { branch, git, reload: reloadGit } = useChatGit({
    client: local ? null : workbenchClient, sessionId: id, syncEpoch: workbenchEpoch, details: panel === 'git',
  })
  const projectLabel = local && phoneProject && session?.workDir === phoneProject ? '默认项目' : sessionSubtitle(session, branch)

  // 本轮改动卡和菜单里的文件数都来自最新一轮检查点；运行中不读，一轮结束或重新对齐后再读。
  const hasItems = state.items.length > 0
  useEffect(() => {
    if (!client || !syncEpoch || state.turnActive || !hasItems) return
    const controller = new AbortController()
    listCheckpoints(client, id, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setCheckpoints(value.checkpoints)
      })
      .catch(() => {
        if (!controller.signal.aborted) setCheckpoints([])
      })
    return () => controller.abort()
  }, [client, id, syncEpoch, state.turnActive, hasItems, revision])
  const latest = useMemo(() => latestTurnCheckpoint(checkpoints), [checkpoints])

  // 后台任务列表只用来把“后台进行中”对到具体的子 Agent 步骤上。
  const backgroundKey = state.backgroundTaskIds.join('\n')
  useEffect(() => {
    if (!client || !backgroundKey) return
    const controller = new AbortController()
    client
      .get<BackgroundSnapshot>(`${sessionPath(id)}/background-tasks`, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setBackgroundTasks(value.tasks ?? [])
      })
      .catch(() => {})
    return () => controller.abort()
  }, [client, id, backgroundKey])

  function sendEditedMessage(edit: EditPreview, message: ReturnType<typeof buildComposerMessage>) {
    const channel = transport.current
    const sent: TaskHandoff = { phase: 'done' }
    const onRejected = () => {
      if (!mounted.current || draftOwner.aborted || deleted.current || transport.current !== channel ||
          handoff.current !== sent || activeEdit.current) return
      // The rewind already succeeded. Keep this edit separate from the current composer.
      const text = edit.team ? stripAgentTeamRequest(message.content).content : message.content
      const retry = { ...edit, target: { ...edit.target }, text, retryOnly: true, epoch: connectionEpoch.current }
      handoff.current = { phase: 'failed', edit: retry }
      if (!focused.current) return recoverEdit()
      activeEdit.current = retry
      setRewindPreview(retry)
      setSheetError('')
      setPanel('edit')
    }
    if (!channel?.send(message, { onRejected, pairedProvider: inputSource() })) throw new Error('回退后未能发送，请核对会话。')
    activeEdit.current = undefined
    handoff.current = sent
    setPanel(null)
    setRewindPreview(null)
  }

  const deliverPendingTask = useEffectEvent(() => {
    const value = handoff.current
    const { task, edit } = value
    if (
      (!task && !edit) || draftOwner.aborted || deleted.current || mutating.current ||
      value.phase === 'rewind' ||
      value.phase === 'done' ||
      value.phase === 'failed' ||
      !ready ||
      !session ||
      state.configPending ||
      (edit && (checkingProvider || (edit.team && editTeams === 'unknown')))
    )
      return
    const live = transport.current?.state
    if (task && checkPaired && checkingProvider) return
    if (task && (ambiguousSource || (checkPaired && task.target?.ordinaryProvider && unverifiedProvider))) {
      value.phase = 'failed'
      return
    }
    if (edit && live?.configPending) return
    const staleEdit = edit && (
      !focused.current || client !== edit.client || session.id !== id || !live || live.sessionId !== id ||
      edit.owner !== editOwner || session.workDir !== edit.workDir || session.agentProfile !== edit.profile ||
      (edit.materials && (!matchesMaterialHistory(edit, live, true) ||
        hasUnconfirmedInput(live) || !!transport.current?.historyPage?.page?.contentTruncated ||
        !!transport.current?.historyPage?.page?.omittedOversizedEntries)) ||
      connectionRef.current !== 'ready' || live.error || live.configPending || chatBusy(live) || live.backgroundTaskIds.length ||
      unverifiedProvider || live.requestedRuntime || teamEditBlocked || !matchesEditRuntime(edit, live, runtime) ||
      state.items.some(item => persistedMessageId(item) === edit.target.targetUserMessageId) ||
      live.items.some(item => persistedMessageId(item) === edit.target.targetUserMessageId)
    )
    if (busy || workspaceMissing || staleEdit ||
        (!edit && (agy || live?.antigravity || session.id !== id || client?.host.id !== hostId || lastUser ||
          !task || !matchesPendingTarget(task, client, session, live?.permissionMode ?? state.permissionMode)))) {
      value.phase = 'failed'
      if (edit) setSheetError('会话或回退目标已变化，修改内容未发送。请核对会话。')
      else setNotice('首条任务留在输入框里了，确认会话状态后再发送。')
      return
    }
    try {
      const desired = task?.runtime
      // Even a matching paired snapshot can predate the first task's selection on this socket.
      const needsBinding = desired && (value.phase === 'config'
        ? !local && !transport.current?.runtimeConfirmed
        : !local || preserveRuntimeProvider(desired.providerId, task?.target?.ordinaryProvider))
      if (desired && (needsBinding || !runtimeMatches(live?.runtime ?? state.runtime, desired))) {
        if (value.phase === 'config') {
          value.phase = 'failed'
          setError('未能切换到所选模型，首条任务已保留在输入框里。')
          return
        }
        value.phase = 'config'
        if (!transport.current?.send({ type: 'set_runtime_config', ...desired }, {
          firstTask: true, ordinaryProvider: task?.target?.ordinaryProvider, editRevision: task?.target?.editRevision,
        })) {
          value.phase = 'failed'
          setError('模型还没准备好，首条任务留在输入框里了。')
        } else if (checkPaired && needsDirectory) setProviderCheck(undefined)
        return
      }
      const message = edit
        ? buildComposerMessage(edit.text, editAttachments(edit), edit.team, edit.sessionReferences)
        : task && buildComposerMessage(task.content, task.attachments, false, sessionTargets(task.references, hostId, id), selectedCommand)
      if (!message) return
      validateCliInputSize(message, edit?.client.host.auth ?? host?.auth ?? 'lan', transport.current?.requiresRuntimeRequestId)
      value.phase = 'done'
      if (edit) {
        sendEditedMessage(edit, message)
        return
      }
      if (!sendFirst((channel, onRejected) => channel.send(message, { firstTask: true, onRejected })))
        throw new Error('首条任务没发出去，确认连接后手动发送。')
    } catch (e) {
      value.phase = 'failed'
      if (edit) setSheetError(errorText(e))
      else setError(errorText(e))
    }
  })
  useEffect(() => {
    let active = true
    // 历史可能先恢复。等早到的网络报告与基线比对后，再决定是否自动首发。
    const task = handoff.current
    void Promise.resolve(task.networkBaseline).then(() => {
      if (active && task === handoff.current) deliverPendingTask()
    })
    return () => {
      active = false
    }
  }, [ready, session, busy, workspaceMissing, state.configPending, state.runtime, target, editTeams, checkingProvider, unverifiedProvider])

  const respondToNotification = useEffectEvent(() => {
    const tap = notification.current
    if (!tap || !ready || !registryReady || !focused.current || !mounted.current || AppState.currentState !== 'active') return
    notification.current = undefined
    const channel = transport.current
    if (!tap.current() || tap.token !== notificationTap || draftOwner.aborted || client?.host.id !== hostId ||
        loaded.owner !== client || channel?.connection !== 'ready' || connectionRef.current !== 'ready') return
    const request = state.permissions.find(item => item.requestId === tap.requestId)
    const response = request && channel.state.permissions.includes(request) && approvalOwner(request) !== null &&
      notificationPermissionResponse(channel.state, tap.action, tap.requestId, tap.requestInstanceId)
    if (!response) {
      setNotice('这条审批已经处理过，或者需要在会话里作答，请核对当前状态。')
      return
    }
    dispatch(response)
  })
  useEffect(() => {
    if (!notification.current) return
    let active = true
    const cancel = () => { if (active) notification.current = undefined }
    const respond = () => {
      if (active) respondToNotification()
    }
    onNotificationFocus.current = () => queueMicrotask(respond)
    if (focused.current) queueMicrotask(respond)
    // 等凭据时还没有 transport。此时失去前台也必须作废，冷启动则等第一次 active。
    const listener = AppState.addEventListener('change', value => {
      if (value === 'background') cancel()
      if (value === 'active') respond()
    })
    const blur = Platform.OS === 'android' ? AppState.addEventListener('blur', cancel) : undefined
    return () => {
      active = false
      onNotificationFocus.current = undefined
      listener.remove()
      blur?.remove()
    }
  }, [ready, registryReady, notificationTap, state])

  // A callback from a dismissed card must not apply to a refreshed payload or a replacement stream.
  const send = (message: ClientMessage) => {
    const live = transport.current?.state
    if (message.type === 'permission_response' || message.type === 'ask_user_question_activity') {
      if (!live || !approval || approvalWaiting || approvalKey(approval) !== approvalKey(message) ||
          activeApproval.current !== state.approval || currentBinding.current !== binding ||
          connectionEpoch.current !== workbenchEpoch || connectionRef.current !== 'ready') return false
      const current = selectToolApproval(hostId, live)
      if (current?.request !== approval || current.waiting) return false
      if (message.type === 'permission_response' && isRuntimeRequest(approval) &&
          !acceptsRuntimeResponse(live, approval, message)) return false
    }
    if (message.type === 'computer_use_permission_response') {
      const request = state.computerUsePermissions.find(item => item.requestId === message.requestId)
      if (!request || !live?.computerUsePermissions.includes(request)) return false
    }
    return dispatch(message)
  }

  function respondToRuntime(action: 'allow' | 'deny' | 'always') {
    const response = action === 'always' && approval && choices?.alwaysLabel
      ? {
          type: 'permission_response' as const, requestId: approval.requestId, allowed: true, rule: 'always',
          ...(approval.requestInstanceId && { requestInstanceId: approval.requestInstanceId }),
        }
      : notificationPermissionResponse(state, action, approval?.requestId, approval?.requestInstanceId)
    if (response) send(response)
  }
  /** 往前翻一批（两页）；in-flight 只认 ref，避免重复请求。更早的内容接在倒置列表末尾（画面顶部），阅读位置不动。 */
  function loadOlderBatch() {
    if (olderInFlight.current) return
    const channel = transport.current
    if (!channel) return
    olderInFlight.current = true
    olderFailedRef.current = false
    setLoadingOlder(true)
    setOlderFailed(false)
    channel
      .loadOlder(2)
      .then((result) => {
        if (!mounted.current) return
        if (result === 'end') setHasOlder(false)
        else if (result === 'unavailable') {
          olderFailedRef.current = true
          setOlderFailed(true)
        }
      })
      .catch(() => {
        olderFailedRef.current = true
        if (mounted.current) setOlderFailed(true)
      })
      .finally(() => {
        olderInFlight.current = false
        if (!mounted.current) return
        setLoadingOlder(false)
        // 整批都并进了已有的折叠行时内容高度不变，不会再有布局回调，这里补一次判断。
        requestAnimationFrame(() => {
          if (mounted.current) maybeLoadOlder()
        })
      })
  }
  /** 滑近顶部（已加载的最早内容）时提前往前翻。只读 ref 和传输层，加载结束的回调里调用也不会读到旧状态。 */
  function maybeLoadOlder() {
    const { viewport, content } = listSize.current
    if (
      olderInFlight.current ||
      olderFailedRef.current ||
      connectionRef.current !== 'ready' ||
      !transport.current?.historyPage?.page?.nextCursor ||
      !shouldPrefetchOlder({
        viewport,
        content,
        toOldest: Math.max(0, content - viewport - scrollMetrics.current.offset),
        batches: autoBatches.current,
      })
    )
      return
    autoBatches.current++
    loadOlderBatch()
  }
  function trackScroll(value: NativeScrollEvent) {
    const offset = value.contentOffset.y
    scrollMetrics.current = { offset }
    listSize.current = { viewport: value.layoutMeasurement.height, content: value.contentSize.height }
    const near = offset < LATEST_SLOP
    if (near !== atLatest) setAtLatest(near)
    const away = offset > value.layoutMeasurement.height
    if (away !== awayFromLatest) setAwayFromLatest(away)
    maybeLoadOlder()
  }
  function retryOlder() {
    olderFailedRef.current = false
    autoBatches.current = 0
    loadOlderBatch()
  }
  /** 回到最新处（倒置列表的起点）：发消息、点「回到最新」时用。 */
  function jumpToLatest() {
    setAwayFromLatest(false)
    showLatest()
  }
  // 列表往往在连上电脑之前就量好了尺寸；连上之后没有新的布局或滚动事件，要补一次判断，
  // 否则不满一屏的会话会停在「加载更早的消息」上不动。
  const prefetchWhenReady = useEffectEvent(() => maybeLoadOlder())
  useEffect(() => {
    if (!ready) return
    const frame = requestAnimationFrame(() => prefetchWhenReady())
    return () => cancelAnimationFrame(frame)
  }, [ready])
  /** iOS 不能在一个弹层收起的同时弹出另一个，先收起再打开。 */
  function openPanel(next: Exclude<Panel, null>) {
    setSheetError('')
    deleteTarget.current = next === 'delete' ? client : null
    if (next === 'stop') setConfirmedStopKey(stopKey)
    if (next === 'browser') setBrowserSelection(undefined)
    const covered = panel !== null || selected !== null
    dismissMessageMenu()
    if (Platform.OS === 'ios' && covered) {
      setPanel(null)
      setTimeout(() => {
        if (mounted.current && (next !== 'delete' || deleteTarget.current === client)) setPanel(next)
      }, 350)
    } else setPanel(next)
  }
  const closePanel = () => {
    if (working) return
    deleteTarget.current = null
    if (panel === 'edit') {
      cancelEditRequest()
      activeEdit.current = undefined
      recoverEdit()
      setRewindPreview(null)
    }
    setPanel(null)
  }
  const openRoute = (pathname: '/changes') =>
    router.push({ pathname, params: { id, host: hostId } })
  const openFiles = (tab: 'changed' | 'all') =>
    router.push({ pathname: '/files', params: { id, host: hostId, tab } })

  /** Returns true when the draft was sent or queued (and is being cleared). */
  function submit(): boolean {
    if (!mounted.current || workspaceMissing || draftOwner.aborted || deleted.current || mutating.current || leaving.current !== composer) return false
    if (ambiguousSource || sourceUnavailable) return false
    const unconfirmedFirst = initialTask?.runtime && !local && (!state.runtimeSelected || projected || !workbench?.legacyPair) &&
      (!lastUser || firstEditor.current === composer) && !transport.current?.runtimeConfirmed
    if (unconfirmedFirst || unverifiedProvider || state.requestedRuntime || inputRouteChanged()) {
      setError('原会话的服务商或模型尚未确认，请重新选择后再发送。')
      return false
    }
    const original = firstEditor.current === composer ? firstRecord.current : undefined
    if (original && (original !== first || !ownsFirst(original))) {
      setError('请先核对原会话和工作目录，首条消息尚未发送。')
      return false
    }
    if (selectedCommand && workbench?.client !== client) return false
    cancelFirstTask(handoff.current)
    try {
      if (agy && (references.length || team)) throw new Error('请移除引用和团队选项，再发送给 Antigravity。')
      const message = buildComposerMessage(
        serializeComposer(draft, references), attachments, team, sessionTargets(references, hostId, id), selectedCommand
      )
      const blocked = runtimeInputError(agy, message)
      if (blocked) throw new Error(blocked)
      if (agy) validateMessageSize(message, host?.auth ?? 'lan')
      else validateCliInputSize(message, host?.auth ?? 'lan', transport.current?.requiresRuntimeRequestId)
      const firstDraft = !agy && canIdentifyCliInput(message) ? original : undefined
      const pairedProvider = inputSource()
      const item = {
        id: `queued-${++queueSeq}`, target, pairedProvider, text: draft.trim(), attachments, team, references, message,
        ...(firstDraft && { firstDraft }),
        ...(message.selectedCommand && { commandTarget: composer.commandTarget }),
      }
      if (busy) {
        if (approval) return false
        clearDraft([...queue, item])
        setError('')
        return true
      }
      if (firstDraft) {
        if (!sendFirst((_, onRejected) => dispatch(message, setError, { onRejected, manualFirst: true }))) return false
      } else {
        if (!dispatch(message, setError, { onRejected: restoreRejected(item), pairedProvider })) return false
        clearDraft()
      }
      showLatest()
      setNotice('')
      setError('')
      return true
    } catch (e) {
      setError(errorText(e))
    }
    return false
  }
  const [focusedTarget, setFocusedTarget] = useState<{ client: ApiClient; signal: AbortSignal }>()
  const archiving = useRef(false)
  useFocusEffect(useCallback(() => {
    if (!client || !ready) return
    const controller = new AbortController()
    setFocusedTarget({ client, signal: controller.signal })
    return () => {
      controller.abort()
      setPanel(current => current === 'menu' ? null : current)
      if (archiving.current) {
        archiving.current = false
        setWorking(false)
      }
    }
  }, [client, ready]))
  // 普通队列只在本页，离开后才退回草稿。交接前先核对本页输入和当前设备的连接代次。
  const canHandoffTeam = teamSurface === 'interrupted' && workspaceAvailable && loadedRegistry && !registryError &&
    registry.selectedId === hostId && host === registry.hosts.find(entry => entry.id === hostId) &&
    workbenchClient?.host.id === hostId && workbenchClient.host.auth === 'lan' && !workbenchClient.host.page &&
    loaded.owner === workbenchClient && !connectionError && !(local && (phoneBusy || phoneError)) &&
    session?.id === id && !session.archived && !workspaceMissing && !working && !panel && !selected &&
    !queue.length && !draft && !attachments.length && !references.length && !team && !composer.selectedCommand &&
    !state.retiredInputs?.length && !state.configPending && !hasUnconfirmedInput(state)
  const currentTeamWorkspace = useRef<TeamWorkspace | undefined>(undefined)
  const teamWorkspace = useMemo(() => {
    if (plan?.sessionId !== id) return
    if (!canHandoffTeam || !focusedTarget || focusedTarget.client !== workbenchClient) return
    const workspace: TeamWorkspace = {
      client: focusedTarget.client,
      sessionId: id,
      isCurrent() {
        const live = transport.current?.state
        const { task, phase, edit } = handoff.current
        return registry.selectedId === hostId && currentTeamWorkspace.current === workspace && !focusedTarget.signal.aborted &&
          mounted.current && focused.current && AppState.currentState === 'active' &&
          !draftOwner.aborted && !deleted.current && !mutating.current && deleteTarget.current !== workbenchClient &&
          !archiving.current && !activeMenu.current && !activeEdit.current && !edit && (!task || phase === 'done' || phase === 'failed') &&
          !firstDelivery.current && !retiredInputs.current.length && leaving.current === composer &&
          connectionRef.current === 'ready' && connectionEpoch.current === workbenchEpoch &&
          live?.sessionId === id && live.teamPlanSignal === state.teamPlanSignal && !live.configPending &&
          !hasUnconfirmedInput(live)
      },
    }
    return workspace
  }, [canHandoffTeam, focusedTarget, workbenchClient, workbenchEpoch, registry, hostId, id, draftOwner, composer, plan, state.teamPlanSignal])
  useLayoutEffect(() => {
    currentTeamWorkspace.current = teamWorkspace
    return () => { currentTeamWorkspace.current = undefined }
  }, [teamWorkspace])
  const archiveDisabled = !ready || !client || client.host.id !== hostId || focusedTarget?.client !== client ||
    session?.id !== id || busy || teamWorking || backgroundCount > 0 || working || !!menuBusy ||
    state.configPending || queue.length > 0
  async function archive() {
    if (archiveDisabled || !focusedTarget || focusedTarget.signal.aborted || archiving.current ||
        draftOwner.aborted || connectionRef.current !== 'ready') return
    const { signal } = focusedTarget
    archiving.current = true
    setWorking(true)
    setError('')
    try {
      await setSessionArchived(focusedTarget.client, id, true, signal)
    } catch (e) {
      if (signal.aborted) return
      archiving.current = false
      setWorking(false)
      if (!draftOwner.aborted) setError(errorText(e))
      return
    }
    // 成功后保持锁定到失焦，避免返回动画期间再次提交。
    if (signal.aborted || draftOwner.aborted || connectionRef.current !== 'ready') return
    refreshDashboard()
    goBack()
  }
  async function rename() {
    const nextTitle = titleDraft.trim()
    if (!client || !nextTitle || working) return
    setWorking(true)
    setSheetError('')
    try {
      await client.request(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { title: nextTitle },
      })
      if (!mounted.current) return
      transport.current?.confirmTitle(nextTitle)
      setSession((value) => (value ? { ...value, title: nextTitle } : null))
      setPanel(null)
    } catch (e) {
      if (mounted.current) setSheetError(errorText(e))
    } finally {
      if (mounted.current) setWorking(false)
    }
  }
  async function remove() {
    if (!client || deleteTarget.current !== client || working || mutating.current || !mounted.current ||
        !focused.current || draftOwner.aborted || deleted.current || workbenchEpoch !== connectionEpoch.current) return
    deleteTarget.current = null
    const channel = transport.current
    const finish = beginMutation(client)
    const parked = parkedComposer(draftKey)
    const text = drafts.get(draftKey)
    const pending = peekPendingTask(hostId, id)
    const savedFirst = native?.get(draftKey)
    let confirmed = false
    try {
      // 同步作废旧按钮和续传流。即使删除失败，也要等新通道重读后才能再次确认。
      connectionEpoch.current++
      const result = await client.delete<{ ok: boolean }>(sessionPath(id))
      if (result?.ok !== true) throw new Error('删除结果未确认，请核对会话记录。')
      confirmed = true
      if (draftOwner.aborted || (mounted.current && channel !== transport.current)) return
      deleted.current = true
      // 导航栈中的另一个页面可能已为同名会话保存了新稿。
      if (parkedComposer(draftKey) === parked && drafts.get(draftKey) === text) {
        drafts.delete(draftKey)
        clearParkedComposer(draftKey)
        if (savedFirst?.sessionId === id) native?.clear(draftKey, savedFirst)
      }
      if (pending) takePendingTask(hostId, id, pending)
      if (mounted.current) {
        setConnection('offline')
        setPanel(null)
        if (focused.current) goBack()
      }
    } catch (e) {
      if (mounted.current && channel === transport.current) {
        deleteTarget.current = client
        setSheetError(errorText(e))
      }
    } finally {
      finish(confirmed ? 'deleted' : 'changed')
    }
  }
  function forkOption(item: ChatItem, current: ChatState): { detail: string; targetMessageId?: string } {
    if (lean) return { detail: '轻量档位不支持分叉' }
    if (current.antigravity) return { detail: '请在电脑端分叉此会话' }
    if (workbenchClient?.host.id !== hostId || session?.id !== id || current.sessionId !== id)
      return { detail: '等会话同步后可用' }
    if (chatBusy(current) || current.status !== 'idle' || current.activeTextId || current.activeThinkingId ||
        current.activeToolId || current.configPending || current.backgroundTaskIds.length || teamWorking)
      return { detail: '请等待当前操作完成后再分叉' }
    if (!persistedMessageId(item)) return { detail: '等这条消息保存后可用' }
    const targetMessageId = forkTargetMessageId(item, current.items, completedReplies)
    return targetMessageId
      ? { targetMessageId, detail: '保留到这条，另开一段新会话' }
      : { detail: '等这条消息收到完整回复后可用' }
  }
  async function fork(item: ChatItem) {
    const menu = activeMenu.current
    const channel = transport.current
    if (!client || !channel || !menu || menu.request || working || menuBusy) return
    const current = () => activeMenu.current === menu && mounted.current && focused.current &&
      !draftOwner.aborted && !deleted.current && transport.current === channel && channel.state.sessionId === id &&
      connectionRef.current === 'ready' && connectionEpoch.current === workbenchEpoch
    const { targetMessageId } = forkOption(item, channel.state)
    if (!current() || !targetMessageId) return
    // Claim this menu before React can render the busy state or receive a second tap.
    menu.request = new AbortController()
    setMenuBusy('fork')
    try {
      const result = await client.post<{ sessionId: string; sourceSessionId?: string; targetMessageId?: string }>(
        `${sessionPath(id)}/branch`, { targetMessageId }, { signal: menu.request.signal }
      )
      if (!current()) return
      if (!validSessionTarget(result?.sessionId) || result.sessionId === id ||
          (result.sourceSessionId !== undefined && result.sourceSessionId !== id) ||
          (result.targetMessageId !== undefined && result.targetMessageId !== targetMessageId))
        throw new Error('分叉回执与所选消息不匹配，请核对会话列表。')
      router.push({ pathname: '/chat/[id]', params: { id: result.sessionId, host: hostId } })
    } catch (e) {
      if (current()) setError(errorText(e))
    } finally {
      if (activeMenu.current === menu) dismissMessageMenu()
    }
  }
  async function previewEdit(item: ChatItem) {
    const targetUserMessageId = persistedMessageId(item)
    const expectedContent = editOriginal(item)
    const channel = transport.current
    const menu = activeMenu.current
    if (!client || client.host.id !== hostId || !channel || !menu || menu.request || !focused.current ||
        !targetUserMessageId?.trim() || !expectedContent?.trim() || busy || working || menuBusy ||
        !ready || session?.id !== id || channel.state.sessionId !== id) return
    const current = () => mounted.current && activeMenu.current === menu && channel === transport.current &&
      !draftOwner.aborted && !deleted.current && currentEditOwner.current === editOwner &&
      connectionEpoch.current === workbenchEpoch && connectionRef.current === 'ready'
    const materials = item.attachments?.length ? item.attachments.map(file => ({
      source: { ...file }, attachment: editAttachment(file),
    })) : undefined
    const input = materials ? item.text : item.commandHistory?.displayText ?? expectedContent
    const original = visibleMessageText(input)
    const team = original !== input
    menu.request = new AbortController()
    setMenuBusy('edit')
    try {
      if (agy || channel.state.antigravity || (team && lean)) {
        throw new Error('当前运行环境不支持回退这条消息。')
      }
      const promptIds = materials && savedPromptIds(channel.state)
      const preview = await previewRewind(client, id, targetUserMessageId, expectedContent, promptIds, menu.request.signal)
      if (current()) {
        const edit = {
          ...preview, expectedContent, client, runtime, editRevision: state.runtimeEditRevision, epoch: workbenchEpoch,
          team, sessionReferences: item.sessionReferences?.map(ref => ({ ...ref })),
          text: original, materials, promptIds, queueTarget: target, owner: editOwner,
          workDir: session.workDir, profile: session.agentProfile,
        }
        activeEdit.current = edit
        setRewindPreview(edit)
        openPanel('edit')
      }
    } catch (e) {
      if (current()) {
        dismissMessageMenu()
        setError(errorText(e))
      }
    } finally {
      if (activeMenu.current === menu) dismissMessageMenu()
    }
  }
  function editBlockedReason(current: ChatState, reviewing = false) {
    if (!rewindPreview || rewindPreview.submitted) return
    if (!ready || !client || !session) return '连接后才能回退。'
    if (checkingProvider) return '正在核对原会话的服务商和模型。'
    if (unverifiedProvider || current.requestedRuntime) return '原会话的服务商或模型尚未确认，请重新选择后再回退。'
    if (rewindPreview.owner !== editOwner || (!reviewing && workbenchEpoch !== rewindPreview.epoch))
      return '连接已变化，请重新选择消息。'
    if (chatBusy(current) || current.configPending || current.backgroundTaskIds.length) return '请等待当前操作完成后再回退。'
    if (workspaceMissing) return '工作目录不可用，暂时无法重新发送。'
    if (session.workDir !== rewindPreview.workDir || session.agentProfile !== rewindPreview.profile)
      return '工作目录或运行环境已变化，请重新选择消息。'
    if (rewindPreview.materials) {
      if (hasUnconfirmedInput(current)) return '请先核对尚未确认的消息。'
      if (!matchesMaterialHistory(rewindPreview, current, !!rewindPreview.retryOnly))
        return '会话记录已变化，请核对原消息。'
      if (rewindPreview.sessionReferences?.some(ref => ref.sessionId === id)) return '会话引用已失效，请核对原消息。'
    }
    if (teamEditBlocked) return teamEditBlocked
    if (rewindPreview.team && editTeams === 'unknown') return '正在读取团队设置。'
    if (!matchesEditRuntime(rewindPreview, current, runtime)) {
      return '会话运行环境已变化，请核对后重试。'
    }
    if (rewindPreview.retryOnly) {
      if (client !== rewindPreview.client || session.id !== id || current.sessionId !== id ||
          current.items.some(item => persistedMessageId(item) === rewindPreview.target.targetUserMessageId))
        return '会话已变化，请复制修改内容后核对会话。'
      return
    }
    if (client !== rewindPreview.client || session.id !== id || current.sessionId !== id || !current.items.some(item =>
      persistedMessageId(item) === rewindPreview.target.targetUserMessageId &&
      editOriginal(item) === rewindPreview.expectedContent && sameReferences(item.sessionReferences, rewindPreview.sessionReferences) &&
      (rewindPreview.materials ? sameEditMaterials(rewindPreview.materials, item.attachments) : !item.attachments?.length)
    )) return '回退目标已变化，请重新选择消息。'
  }
  const editBlocked = editBlockedReason(state) || (rewindPreview?.materials?.some(slot => !slot.attachment)
    ? '材料内容缺失，请逐项重新选择后再发送。' : undefined)
  const canReviewEdit = rewindPreview?.materials && !rewindPreview.retryOnly && !rewindPreview.submitted &&
    rewindPreview.epoch !== workbenchEpoch && !editBlockedReason(state, true)
  function updateEdit(edit: EditPreview) {
    activeEdit.current = edit
    if (edit.retryOnly) handoff.current.edit = edit
    setRewindPreview(edit)
    setSheetError('')
  }
  function changeEditText(text: string) {
    const edit = activeEdit.current
    if (!edit || edit.target !== rewindPreview?.target || editRequest.current) return
    updateEdit({ ...edit, text })
  }
  // An Android picker can background the app and retire the socket. Keep its
  // local selection, but require a fresh preview and a new confirmation.
  async function changeEditMaterial(index?: number) {
    const edit = rewindPreview
    const channel = transport.current
    if (!client || !edit?.materials || activeEdit.current !== edit || editRequest.current || working ||
        !channel || !focused.current || !mounted.current || draftOwner.aborted || deleted.current ||
        edit.owner !== currentEditOwner.current || edit.client !== client || channel.state.sessionId !== id) return
    const request = beginEditRequest(index !== undefined)
    const ownsRequest = () => editRequest.current === request
    const current = () => ownsRequest() && activeEdit.current === edit &&
      mounted.current && focused.current && !draftOwner.aborted && !deleted.current && channel === transport.current
    try {
      if (index === undefined) {
        if (!canReviewEdit || editBlockedReason(channel.state, true) || connectionEpoch.current !== workbenchEpoch) return
        const preview = await previewRewind(client, id, edit.target.targetUserMessageId, edit.expectedContent, edit.promptIds, request.controller.signal)
        if (current() && connectionRef.current === 'ready' && connectionEpoch.current === workbenchEpoch)
          updateEdit({ ...edit, ...preview, epoch: workbenchEpoch })
        return
      }
      const slot = edit.materials[index]
      if (!slot) return
      const { pickChatMaterial } = await import('../../ui/chatMaterials')
      if (!current()) return
      const picked = await pickChatMaterial(slot.source.type === 'image' ? 'photos' : 'file', request.controller.signal)
      if (!current() || !picked.length) return
      const attachment = picked.length === 1 && editAttachment(picked[0])
      if (!attachment || attachment.type !== slot.source.type) {
        setSheetError(slot.source.type === 'image' ? '请为这一项选择一张可读取的图片。' : '请为这一项选择一个可读取的文件。')
        return
      }
      const materials = edit.materials.map(item => item === slot ? { ...slot, attachment } : item)
      updateEdit({ ...edit, materials })
    } catch (error) {
      if (current()) setSheetError(errorText(error))
    } finally {
      if (ownsRequest()) {
        cancelEditRequest()
        if (request.parkOnReturn && handoff.current.edit?.target === edit.target) recoverEdit()
      }
    }
  }
  async function resendEdit() {
    if (!client || !focused.current || !rewindPreview || activeEdit.current !== rewindPreview || editRequest.current || editBlocked || working || mutating.current ||
        !mounted.current || draftOwner.aborted || deleted.current) return
    const channel = transport.current
    if (!channel || currentEditOwner.current !== rewindPreview.owner ||
        connectionEpoch.current !== rewindPreview.epoch || connectionRef.current !== 'ready') {
      setSheetError('连接已变化，请重新选择消息。')
      return
    }
    let message: ReturnType<typeof buildComposerMessage>
    try {
      const blocked = editBlockedReason(channel.state)
      if (blocked) throw new Error(blocked)
      message = buildComposerMessage(editText, editAttachments(rewindPreview), rewindPreview.team, rewindPreview.sessionReferences)
      if (rewindPreview.materials && !canIdentifyCliInput(message)) throw new Error('带材料的命令无法确认送达，请改为普通消息。')
      validateCliInputSize(message, client.host.auth, channel.requiresRuntimeRequestId)
      if (rewindPreview.materials && message.sessionReferences?.length) {
        const request = beginEditRequest()
        const { signal } = request.controller
        try {
          for (const { sessionId } of message.sessionReferences) {
            const ref = await client.get<Session>(sessionPath(sessionId) + '/summary', { signal })
            if (signal.aborted || activeEdit.current !== rewindPreview) return
            if (ref?.id !== sessionId) throw new Error('引用会话已变化。')
          }
        } catch {
          if (!signal.aborted && activeEdit.current === rewindPreview)
            setSheetError('无法确认引用会话，请核对后重试。')
          return
        } finally {
          if (editRequest.current === request) cancelEditRequest()
        }
        if (transport.current !== channel || connectionEpoch.current !== rewindPreview.epoch ||
            connectionRef.current !== 'ready' || mutating.current || draftOwner.aborted || deleted.current) return
        const changed = editBlockedReason(channel.state)
        if (changed) throw new Error(changed)
        validateCliInputSize(message, client.host.auth, channel.requiresRuntimeRequestId)
      }
      if (rewindPreview.retryOnly) {
        sendEditedMessage(rewindPreview, message)
        return
      }
    } catch (error) {
      setSheetError(errorText(error))
      return
    }
    const { targetUserMessageId } = rewindPreview.target
    activeEdit.current = undefined
    const finish = beginMutation(client)
    const attempt: TaskHandoff = { phase: 'rewind', edit: rewindPreview }
    handoff.current = attempt
    try {
      const result = await client.post<RewindPreview & { mode: string }>(`${sessionPath(id)}/rewind`, {
        targetUserMessageId,
        expectedContent: rewindPreview.expectedContent,
        ...(rewindPreview.previewToken !== undefined && { previewToken: rewindPreview.previewToken }),
        mode: 'conversation',
      })
      if (!mounted.current || handoff.current !== attempt || attempt.phase !== 'rewind') return
      const removed = result?.conversation?.removedMessageIds
      if (channel !== transport.current || result?.target?.targetUserMessageId !== targetUserMessageId ||
          result.mode !== 'conversation' || !Number.isSafeInteger(result.conversation?.messagesRemoved) ||
          result.conversation.messagesRemoved < 1 || (removed !== undefined && removed[0] !== targetUserMessageId) ||
          (rewindPreview.materials && !matchesMaterialReceipt(rewindPreview, result, id))) {
        throw new Error('回退回执与当前会话不匹配')
      }
      if (connectionEpoch.current !== rewindPreview.epoch || !matchesEditRuntime(rewindPreview, channel.state, runtime)) {
        setSheetError('会话运行环境已变化，修改内容未发送。请核对会话。')
        return
      }
      handoff.current = { ...attempt, phase: 'initial' }
    } catch (e) {
      // HTTP 回退不受 WebSocket cseq 保护。只重读历史，不重试回退或推测应当补发。
      if (mounted.current && handoff.current === attempt) setSheetError(`${errorText(e)}。未确认回退，修改内容未发送。请核对历史。`)
    } finally {
      if (mounted.current && handoff.current.edit === attempt.edit) setRewindPreview({ ...rewindPreview, submitted: true })
      finish('changed')
    }
  }
  useFocusEffect(refreshChangedSession)
  function copy(text: string) {
    void Clipboard.setStringAsync(text)
      .then((ok) => {
        if (!ok) throw new Error('系统没有允许复制，请用“选择文字”手动选取。')
        if (mounted.current) showNotice('已复制。', true)
      })
      .catch((e) => {
        if (mounted.current) setError(errorText(e))
      })
  }

  // 消息流：连续工具调用合成一组；展开状态留在页面里，列表回收行时不丢。
  // 子 Agent 内部的工具步骤只在它自己的页面里看，不混进主对话。
  const rows = useMemo(
    () =>
      visibleChatRows(
        buildChatRows(
          state.items.filter((item) => !item.parentToolUseId),
          state.turnActive,
          { clock: turnClock }
        ),
        ui.open
      ),
    [state.items, state.turnActive, turnClock, ui.open]
  )
  // 倒置列表从最新的一行排起。
  const latestFirst = useMemo(() => {
    const latest = [...rows].reverse()
    // Keep unconfirmed material visible without treating it as the new stream's last turn or queue gate.
    if (state.retiredInputs?.length) {
      const live = latest.findLastIndex(row => row.kind === 'message' && row.item.id.startsWith('live:'))
      const retired = state.retiredInputs.map(item => ({ kind: 'message' as const, key: item.id, item }))
      latest.splice(live + 1, 0, ...retired.reverse())
    }
    return latest
  }, [rows, state.retiredInputs])
  const waitingKey = state.permissions.map((request) => request.toolUseId ?? '').join('\n')
  const runningBackgroundKey = backgroundCount
    ? backgroundTasks
        .filter((task) => task.status === 'running' && task.toolUseId)
        .map((task) => task.toolUseId)
        .join('\n')
    : ''
  const stepContext = useMemo<StepContext>(
    () => ({
      workDir: session?.workDir,
      waiting: new Set(waitingKey.split('\n').filter(Boolean)),
      background: new Set(runningBackgroundKey.split('\n').filter(Boolean)),
      activeThinkingId: state.activeThinkingId,
      turnActive: state.turnActive,
    }),
    [session?.workDir, waitingKey, runningBackgroundKey, state.activeThinkingId, state.turnActive]
  )
  const toggleStep = useCallback(
    (key: string) => setUi((value) => ({ ...value, expanded: toggle(value.expanded, key) })),
    []
  )
  const toggleOpen = useCallback(
    (key: string, live = false) => setUi((value) => toggleGroupOpen(value, key, live)),
    []
  )
  const reveal = useCallback(
    (key: string) => setUi((value) => ({ ...value, revealed: toggle(value.revealed, key) })),
    []
  )
  const longPress = useCallback((item: ChatItem, layout: BubbleLayout) => {
    if (activeMenu.current?.request) return
    const selection = { item, layout }
    activeMenu.current = { selection }
    setSelected(selection)
  }, [])
  const messageTabs = useMemo(() => {
    const byMessage = new Map<string, NonNullable<ChatState['browserTabs']>>()
    for (const tab of state.browserTabs ?? []) {
      if (tab.sessionId !== id) continue
      const group = byMessage.get(tab.messageId) ?? []
      group.push(tab)
      byMessage.set(tab.messageId, group)
    }
    return byMessage
  }, [state.browserTabs, id])
  const renderRow = useCallback(
    ({ item: row }: { item: ChatRow }) =>
      row.kind === 'message' ? (
        <Message item={row.item} onLongPress={longPress}
          browserActions={row.item.type === 'user' && row.item.sourceMessageId ? messageTabs.get(row.item.sourceMessageId)?.map(tab => (
            <Button key={browserKey(tab)} variant="secondary" icon="globe"
              title={[tab.state === 'closed' ? '浏览器回放' : '浏览器实况', tab.origin].filter(Boolean).join(' · ')}
              onPress={() => {
                setBrowserSelection(browserKey(tab))
                setPanel('browser')
              }} />
          )) : null} />
      ) : row.kind === 'turn' ? (
        <TurnFold label={row.label} images={row.images} open={ui.open.has(row.key)} onToggle={() => toggleOpen(row.key)} />
      ) : (
        <StepGroup
          row={row}
          context={stepContext}
          ui={ui}
          onToggleStep={toggleStep}
          onToggleOpen={toggleOpen}
          onReveal={reveal}
        />
      ),
    [longPress, stepContext, ui, toggleStep, toggleOpen, reveal, messageTabs]
  )

  // 一轮结束：不在运行、最后一条不是用户消息（长的一轮里用户消息可能还在更早的分页里）。
  const turnSettled = !busy && hasItems && state.items.at(-1)?.type !== 'user'
  const meta = turnSettled
    ? turnMeta({ items: state.items, checkpoint: latest, local: turnClock, modelId: runtime?.modelId })
    : ''

  // 连接问题只在这一处说明并给出重试；导航栏副标题只显示状态。
  // 回到前台、切网这类短暂断线通常自己就恢复了，过一会儿还没好才提示。
  const reconnect = () => {
    cancelFirstTask(handoff.current)
    transport.current?.reconnect()
  }
  const connectionProblem: {
    tone: 'attention' | 'error'
    text: string
    action: 'retry' | 'hosts'
  } | null = connectionError
    ? { tone: 'error', text: connectionError, action: 'hosts' }
    : connection === 'pairing_required'
      ? {
          tone: 'error',
          text: recoveryError || '这台电脑的配对已经失效，重新配对后才能继续。',
          action: 'hosts',
        }
      : !connectionNotice.banner && connection !== 'ready'
        ? null
      : showsReconnectBanner(connection)
        ? {
            tone: 'attention',
            text: recoveryError || '连接已断开，正在自动重连。',
            action: 'retry',
          }
        : recoveryError
          ? { tone: 'error', text: recoveryError, action: 'retry' }
          : null
  const liveTabs = state.browserTabs?.filter(tab => tab.state !== 'closed')
  const noticeArea = [
    first && native?.needsReview(first) && ownsSlot ? (
      <Callout key="recovered-first" tone="info">
        会话已创建。请先核对记录，确认首条消息未送达后再手动发送。
        {first.missing ? '部分材料未能恢复，请重新添加。' : ''}
        {first.pickAgain ? '请在当前连接上重新选择命令。' : ''}
      </Callout>
    ) : null,
    agy?.state === 'resume' ? (
      <Callout key="resume">请先在电脑上恢复 Antigravity 会话。</Callout>
    ) : null,
    agy?.configStatus === 'deferred' ? (
      <Callout key="deferred">本轮结束后应用新配置。</Callout>
    ) : null,
    agy?.configStatus === 'failed' ? <Callout key="config" tone="error">配置未能在电脑上生效。</Callout> : null,
    ready && liveTabs?.length ? (
      <Button key="browser" variant="secondary" icon="globe"
        title={liveTabs.some(tab => tab.state === 'paused') ? '浏览器 · 人工接管中' : '查看浏览器实况'}
        onPress={() => openPanel('browser')} />
    ) : null,
    connectionProblem ? (
      <Callout key="connection" tone={connectionProblem.tone}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text
            selectable
            style={{
              flex: 1,
              ...type.meta,
              color: connectionProblem.tone === 'error' ? colors.err : colors.attnInk,
            }}
          >
            {local ? phoneError || '本机连接已断开，请重新连接。' : connectionProblem.text}
          </Text>
          <Button
            title={local ? '重新连接本机' : connectionProblem.action === 'hosts' ? (isH5 ? '重新连接' : '管理电脑') : '重试'}
            busy={local && phoneBusy}
            size="sm"
            variant="outline"
            pill
            onPress={() => {
              if (local) {
                cancelFirstTask(handoff.current)
                void startPhone?.()
              } else if (connectionProblem.action !== 'hosts') reconnect()
              else if (isH5) reconnectH5(host?.auth === 'remote')
              else router.push('/hosts')
            }}
          />
        </View>
      </Callout>
    ) : null,
    workspaceMissing ? (
      <Callout key="workspace" tone="error">
        这段会话的工作目录已经不可用。请恢复目录后继续。
      </Callout>
    ) : null,
    ambiguousSource || sourceUnavailable ? (
      <InlineError key="source" text={ambiguousSource ? legacySourceNotice : '无法确认原服务商，请重新选择后再发送。'} />
    ) : null,
    error || (revisionChanged && !ambiguousSource) ? (
      <InlineError key="error" text={error || '服务商或模型已变化，请重新选择后再发送。'} />
    ) : null,
    approval && !runtimeCard && approvalWaiting ? (
      <Callout key="approval-feedback" tone="info">{approvalWaiting}</Callout>
    ) : null,
    notice ? (
      <Callout key="notice" tone="info">
        {notice}
      </Callout>
    ) : null,
    state.configPending ? (
      <Callout key="config" tone="info">
        正在等待确认新的运行配置…
      </Callout>
    ) : null,
    teamPlan.control?.state === 'partial' || teamPlan.control?.state === 'paused' ? (
      <Button key="team-control" title={teamPlan.control.state === 'paused' ? '团队已暂停 · 选择成员恢复' : '核对团队成员状态'}
        variant="secondary" onPress={() => openPanel('team')} />
    ) : null,
    teamPlan.plan && teamSurface ? (
      <TeamPlanCard
        key={`team:${teamPlan.plan.planId}`}
        plan={teamPlan.plan}
        surface={teamSurface}
        team={teamPlan}
        ready={ready}
        hostId={hostId}
        workspace={teamWorkspace}
        onOpen={() => setTeamSheet({ planId: teamPlan.plan?.planId, open: true })}
      />
    ) : null,
  ].filter(Boolean)
  const runStartedAt = state.turnActive
    ? turnClock.live
      ? turnClock.startedAt
      : (serverTurnStart ?? turnClock.startedAt)
    : undefined
  const approvalToolUseId = approval?.toolUseId
  const captionStep = useMemo(
    () =>
      pendingStepLabel(state.items, approvalToolUseId, session?.workDir) ??
      currentStepLabel(state.items, session?.workDir),
    [state.items, approvalToolUseId, session?.workDir]
  )
  const outputTokens = useMemo(() => turnOutputTokens({ items: state.items }).tokens, [state.items])
  // 「…」菜单头部和上下文底单共用一份占用：优先用电脑上报的实时上下文，读不到再用本轮用量近似。
  const insight = useContextInspection({
    client,
    sessionId: id,
    active: panel === 'menu' || panel === 'context',
    requestMetrics: panel === 'context',
    refreshKey: state.usageRevision,
    runtimeUsage: state.runtimeUsage,
  })
  const usageSummary = contextSummary({
    snapshot: insight.snapshot,
    usage: state.usage,
    window: contextWindow(runtime?.modelId, knownModel?.context),
  })
  // 输入框上方唯一的运行提示；等批准时同一行变琥珀。
  const caption = busy ? (
    <StatusCaption
      step={captionStep}
      waiting={waitingForDecision}
      compacting={state.status === 'compacting'}
      startedAt={runStartedAt}
      tokens={outputTokens}
    />
  ) : undefined
  const queued = queue.length ? (
    <QueuedMessages
      items={queue}
      paused={queuePaused}
      onWithdraw={(itemId) => withdrawQueued([itemId])}
      onSendNow={checkPaired && needsDirectory ? id => requestDelivery(id, 'send') : sendQueuedNow}
      onGuide={checkPaired && needsDirectory ? id => requestDelivery(id, 'steer') : guideQueued}
      guiding={state.turnActive && (!agy || (agy.state === 'active' && !!state.runtimeUsage?.runId))}
      guideDisabled={
        !ready ||
        !!queue[0]?.pausedFor ||
        queueGate.pendingUser ||
        waitingForDecision ||
        state.configPending ||
        workspaceMissing ||
        queueGate.deliveryUncertain
      }
    />
  ) : null
  const above =
    noticeArea.length || queued ? (
      <>
        {noticeArea}
        {queued}
      </>
    ) : undefined
  const sheetNow = useNow(panel === 'activity' && state.turnActive)
  const elapsed = runStartedAt && state.turnActive ? elapsedLabel(runStartedAt, sheetNow) : undefined

  // 菜单锚在导航栏下沿（kit 的 Menu 在 Android 上不覆盖状态栏）。
  const menuTop = (simulatedPhoneChrome ? 54 : insets.top) + 46
  const changedCount = latest?.code.filesChanged.length ?? 0
  const menuItems: ActionMenuItem[] = [
    {
      key: 'rename',
      label: '重命名',
      icon: 'pencil',
      onPress: () => {
        setTitleDraft(title === '会话' ? '' : title)
        openPanel('rename')
      },
    },
    {
      key: 'copy-id',
      label: '复制会话 ID',
      icon: 'copy',
      onPress: () => {
        setPanel(null)
        copy(id)
      },
    },
    { key: 'sync', label: '重新同步', icon: 'refresh-cw', onPress: reconnect },
    {
      key: 'archive',
      label: '归档',
      icon: 'arrow-down',
      disabled: archiveDisabled,
      onPress: () => void archive(),
    },
    {
      key: 'delete',
      label: '删除会话…',
      icon: 'trash',
      destructive: true,
      onPress: () => openPanel('delete'),
    },
    'separator',
    {
      key: 'changes',
      label: '更改',
      icon: 'git-branch',
      count: changedCount || undefined,
      onPress: () => openFiles('changed'),
    },
    { key: 'files', label: '文件', icon: 'folder', onPress: () => openFiles('all') },
    ...(browserAvailable ? [{
      key: 'browser', label: '浏览器实况与回放', icon: 'globe' as const,
      count: liveTabs?.length || undefined, onPress: () => openPanel('browser'),
    }] : []),
    {
      key: 'workflows',
      label: state.runtimePlan?.length ? '计划与工作流' : '工作流',
      icon: 'list-checks',
      count: state.workflowRuns?.filter(run => run.status === 'running').length || undefined,
      onPress: () => openPanel('workflows'),
    },
    ...(teamPlan.plan?.state === 'running' ? [{
      key: 'team', label: '团队与任务', icon: 'list-checks' as const, onPress: () => openPanel('team'),
    }] : []),
    {
      key: 'activity',
      label: '运行中',
      icon: 'activity',
      count: activity.runningCount || undefined,
      onPress: () => openPanel('activity'),
    },
  ]

  const messageActions = (item: ChatItem): MessageAction[] => {
    const persisted = persistedMessageId(item)
    const text = visibleMessageText(item.text)
    const actions: MessageAction[] = [
      { key: 'copy', label: '复制', icon: 'copy', disabled: !text },
      { key: 'select', label: '选择文字', icon: 'text-cursor', disabled: !text },
    ]
    if (item.type === 'user')
      actions.push({
        key: 'edit',
        group: true,
        label: '编辑后重新发送',
        icon: 'pencil',
        detail: busy
          ? '这一轮结束后才能用'
          : !persisted
            ? '等这条消息保存后可用'
            : !editOriginal(item)?.trim()
              ? '无法核对原文或材料，请复制文字后重新添加材料'
              : '回退到这条消息，保留当前文件',
        disabled: busy || working || !persisted?.trim() || !editOriginal(item)?.trim() || menuBusy === 'fork',
        busy: menuBusy === 'edit',
      })
    const option = forkOption(item, state)
    actions.push({
      key: 'fork',
      group: item.type !== 'user',
      label: '从这里分叉',
      icon: 'git-fork',
      detail: option.detail,
      disabled: !option.targetMessageId || working || menuBusy === 'edit',
      busy: menuBusy === 'fork',
    })
    return actions
  }
  function runMessageAction(key: MessageAction['key']) {
    const item = selected?.item
    if (!item || activeMenu.current?.selection !== selected) return
    const text = visibleMessageText(item.text)
    if (key === 'copy') {
      dismissMessageMenu()
      copy(text)
    } else if (key === 'select') {
      setSelectText(text)
      openPanel('select')
    } else if (key === 'edit') void previewEdit(item)
    else if (key === 'fork') void fork(item)
  }

  const modeUnavailable = busy
    ? '这一轮结束后才能切换。'
    : state.configPending
      ? '正在等待确认上一次修改。'
      : !ready
        ? '恢复连接后才能切换。'
        : undefined

  return (
    <ToolImageLoaderContext.Provider value={toolImages}>
    <ScreenView>
      <NavBar
        floating
        back
        title={title}
        subtitle={connectionNotice.label ? (local && connection === 'pairing_required' ? '需要重新连接本机' : connectionLabels[connection]) : projectLabel || host?.name}
        right={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ActivityCapsule
              progress={activity.progress}
              runningCount={activity.runningCount}
              tone={activity.tone}
              active={activity.active}
              visible={activity.capsuleVisible}
              launching={teamLaunching !== undefined}
              onPress={() => openPanel('activity')}
            />
            <FloatingButton
              icon="more"
              label="会话操作"
              active={panel === 'menu'}
              disabled={working}
              onPress={() => openPanel('menu')}
            >
              {working ? <Spinner /> : null}
            </FloatingButton>
          </View>
        }
      />
      <Toast text={teamToast} top={menuTop + 8} />
      <KeyboardViewport style={{ flex: 1 }}>
        <View style={{ flex: 1 }}>
          <FlatList
            ref={list}
            inverted
            // Android's native clipping can detach transformed cells during
            // entry/layout and only reattach them on scroll. A two-message
            // conversation must show its first message without that gesture.
            // Keep FlatList virtualization, without the extra native clipping.
            removeClippedSubviews={false}
            data={latestFirst}
            extraData={ui}
            keyExtractor={(row) => row.key}
            renderItem={renderRow}
            style={{ flex: 1 }}
            // 倒置后 paddingTop 在画面底部、paddingBottom 在画面顶部。
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 16,
              paddingBottom: 12,
              gap: 16,
              flexGrow: 1,
              // Inversion flips the main axis: put spare space below the
              // oldest message on screen, keeping short conversations at top.
              justifyContent: 'flex-end',
              width: '100%',
              maxWidth: 800,
              alignSelf: 'center',
            }}
            keyboardShouldPersistTaps="handled"
            // 往上翻着看时，最新那条还在变长（流式输出、一轮结束后折叠）也不挪动正在看的内容；
            // 锚点跳过正在变化的最新一行（列表头部由 VirtualizedList 单独计入）。停在最新处时不开，
            // 新内容自然贴底。
            maintainVisibleContentPosition={atLatest ? undefined : { minIndexForVisible: 1 }}
            onLayout={({ nativeEvent }) => {
              listSize.current.viewport = nativeEvent.layout.height
              maybeLoadOlder()
            }}
            onScrollBeginDrag={() => {
              autoBatches.current = 0
            }}
            onScroll={({ nativeEvent }) => trackScroll(nativeEvent)}
            // 滚动事件有节流，一次快速甩到顶时最后的位置可能收不到；停下时再按最终位置判断一次。
            onScrollEndDrag={({ nativeEvent }) => trackScroll(nativeEvent)}
            onMomentumScrollEnd={({ nativeEvent }) => trackScroll(nativeEvent)}
            scrollEventThrottle={100}
            onContentSizeChange={(_, height) => {
              listSize.current.content = height
              maybeLoadOlder()
            }}
            // 倒置列表的尾部在画面顶部。头尾始终挂着、没内容时只隐藏，保持位置用的下标才不会变。
            ListFooterComponentStyle={hasOlder ? undefined : { display: 'none' }}
            ListFooterComponent={
              <OlderHistoryStatus
                loading={loadingOlder}
                failed={olderFailed}
                ready={ready}
                onLoad={retryOlder}
              />
            }
            ListEmptyComponent={
              ready ? (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 8 }}>
                  <Text style={{ ...type.headline, color: colors.ink, textAlign: 'center' }}>
                    从这里开始
                  </Text>
                  <Text style={{ ...type.sub, color: colors.ink3, textAlign: 'center' }}>
                    {`说说你想做什么，任务会在 ${host?.name ?? '电脑'} 上执行。下面可以换模型和权限模式。`}
                  </Text>
                </View>
              ) : connectionProblem ? undefined : (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                  <Spinner size={20} />
                </View>
              )
            }
            // 头部在画面底部，紧挨着最新一条：操作电脑的确认、本轮改动和用时。
            ListHeaderComponentStyle={
              state.computerUsePermissions.length || (turnSettled && (latest || meta)) ? undefined : { display: 'none' }
            }
            ListHeaderComponent={
              <View style={{ gap: 14 }}>
                {state.computerUsePermissions.map((request) => (
                  <Card key={request.requestId}>
                    <Text style={{ fontSize: 15, fontWeight: '600', color: colors.ink }}>
                      操作电脑需要在电脑上确认
                    </Text>
                    {request.request.reason ? (
                      <Text style={{ ...type.sub, color: colors.ink2 }}>
                        {request.request.reason}
                      </Text>
                    ) : null}
                    <Callout>请在电脑设置里完成全局启用和系统权限授权。</Callout>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Button
                        title="刷新授权状态"
                        variant="secondary"
                        style={{ flex: 1 }}
                        onPress={reconnect}
                      />
                      <Button
                        title="拒绝本次请求"
                        variant="danger"
                        disabled={!ready}
                        style={{ flex: 1 }}
                        onPress={() =>
                          send({
                            type: 'computer_use_permission_response',
                            requestId: request.requestId,
                            response: {
                              granted: [],
                              denied: request.request.apps.map((app) => ({
                                bundleId: app.resolved?.bundleId ?? app.requestedName,
                                reason: 'user_denied',
                              })),
                              flags: {
                                clipboardRead: false,
                                clipboardWrite: false,
                                systemKeyCombos: false,
                              },
                              userConsented: false,
                            },
                          })
                          }
                        />
                      </View>
                    </Card>
                  ))}
                  {turnSettled ? (
                    <SessionChangesCard
                      checkpoint={latest}
                      onOpen={() => openFiles('changed')}
                      onUndo={local ? undefined : () => openRoute('/changes')}
                    />
                  ) : null}
                  {meta ? <Mono style={{ fontSize: 12, color: colors.ink3 }}>{meta}</Mono> : null}
                </View>
            }
          />
          {awayFromLatest ? (
            <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 12, alignItems: 'center' }}>
              <FloatingButton icon="arrow-down" label="回到最新" onPress={jumpToLatest} />
            </View>
          ) : null}
        </View>
        {approval ? (
          <>
            {above || caption ? (
              <View style={{ paddingHorizontal: 12, paddingTop: 10, gap: 8 }}>
                {above}
                {caption}
              </View>
            ) : null}
            {runtimeCard ? (
              <RuntimeToolDecision
                request={approval}
                choices={choices?.kind === 'tool' ? choices : undefined}
                waiting={approvalWaiting}
                ready={ready}
                position={approvalPosition}
                respond={respondToRuntime}
                onStop={() => openPanel('stop')}
              />
            ) : (
              <Approval
                key={state.approval?.draft.key}
                request={approval}
                draft={state.approval?.draft}
                submitted={!!state.approval?.waiting || !!approval.submitting}
                ownerKey={legacyOwner}
                client={client}
                runtime={runtime}
                ready={ready && !approvalWaiting}
                send={send}
                serverError={state.error}
                position={approvalPosition}
                onStop={() => openPanel('stop')}
                workDir={session?.workDir ?? undefined}
              />
            )}
          </>
        ) : (
          <ChatComposer
            runtimeCommands={runtimeCommands}
            runtimeImage={agy?.image}
            onBrowser={browserAvailable ? () => openPanel('browser') : undefined}
            client={client}
            catalogEpoch={workbenchEpoch}
            sessionId={id}
            workDir={session?.workDir ?? undefined}
            runtime={runtime}
            references={references}
            onReferences={(value) => editDraft({ references: value })}
            draft={draft}
            onDraft={(draft, selection) => editDraft({
              draft, ...editComposerCommand(leaving.current, draft, selection, client, session?.workDir),
            })}
            attachments={attachments}
            onAttachments={(value) => {
              // 换了材料，之前关于材料的错误就过时了。
              editDraft({ attachments: value })
              setError('')
            }}
            team={team}
            onTeam={(value) => editDraft({ team: value })}
            computer={computer}
            lean={lean}
            empty={!hasItems}
            busy={busy}
            background={teamWorking}
            queueing={busy}
            disabled={!workbenchClient || state.configPending || workspaceMissing || working || agy?.state === 'resume'}
            run={runCapsule({
              mode: permissionMode,
              model: runtime ? modelLabel : local ? '默认' : undefined,
              effort: runtime?.effortLevel,
              disabled: !ready || state.configPending || workspaceMissing,
              locked: busy && !agy,
            })}
            onOpenRun={() => openPanel('run')}
            onSend={submit}
            onStop={() => openPanel('stop')}
            onError={setError}
            above={above}
            caption={caption}
          />
        )}
      </KeyboardViewport>
      {teamPlan.plan && teamSurface === 'review' ? (
        <TeamPlanSheet
          key={teamPlan.plan.planId}
          visible={teamSheetOpen}
          onClose={() => setTeamSheet((value) => ({ ...value, open: false }))}
          plan={teamPlan.plan}
          team={teamPlan}
          client={client}
          ready={ready}
          leaderRuntime={runtime ? teamRuntime(runtime) : undefined}
        />
      ) : null}
      <ActionMenu
        visible={panel === 'menu'}
        onClose={() => setPanel(null)}
        anchor={{ top: menuTop, right: 16 }}
        items={menuItems}
        header={
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={local ? '查看本机项目文件' : ['查看 Git、PR 和 CI', branch, displayPath(session?.workDir)].filter(Boolean).join('，')}
              onPress={() => local ? openFiles('all') : openPanel('git')}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 }}
            >
              <Icon name={local ? 'folder' : 'git-branch'} size={16} color={colors.ink3} />
              <Mono numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, fontSize: 12.5, color: colors.ink3 }}>
                {local ? projectLabel || '本机项目' : [displayPath(session?.workDir) || '默认目录', branch].filter(Boolean).join(' · ')}
              </Mono>
              <Icon name="chevron-right" size={14} color={colors.chevron} />
            </Pressable>
            {!local && linkPath ? (
              <Text style={{ fontSize: 12, color: colors.ink3 }}>
                {`连接：${linkPathLabels[linkPath]}`}
              </Text>
            ) : null}
            <ContextMenuHeader
              modelLabel={runtime ? modelLabel : undefined}
              summary={usageSummary}
              onPress={() => openPanel('context')}
            />
          </>
        }
      />
      {!local && panel === 'git' ? (
        <GitSheet client={workbenchClient} sessionId={id} git={git} reload={reloadGit} onClose={closePanel} />
      ) : null}
      {panel === 'team' ? (
        <TeamControlSheet key={JSON.stringify([teamPlan.plan?.incarnationId, teamPlan.plan?.planId, teamPlan.plan?.revision, teamPlan.control?.revision])}
          team={teamPlan} ready={ready} onClose={closePanel} />
      ) : null}
      {panel === 'browser' ? (
        <BrowserSheet client={client} tabs={state.browserTabs} ready={!!workbenchClient} syncEpoch={workbenchEpoch}
          initialKey={browserSelection} onClose={closePanel}
          onSync={reconnect} onStop={() => openPanel('stop')} />
      ) : null}
      {panel === 'workflows' ? (
        <WorkflowSheet
          client={workbenchClient}
          sessionId={id}
          syncEpoch={workbenchEpoch}
          backgroundKey={backgroundKey}
          runs={state.workflowRuns}
          notifications={loaded.owner === client ? loaded.taskNotifications : undefined}
          plan={state.runtimePlan}
          onAgent={agentId => {
            closePanel()
            router.push({ pathname: '/subagent', params: { id, host: hostId, agentId } })
          }}
          onClose={closePanel}
        />
      ) : null}
      <ContextSheet
        visible={panel === 'context'}
        onClose={closePanel}
        summary={usageSummary}
        modelLabel={runtime ? modelLabel : undefined}
        usage={state.usage}
        timing={state.timing}
        snapshot={insight.snapshot}
        stats={insight.stats}
        loading={insight.loading}
        failed={insight.failed}
        onRetry={insight.reload}
      />
      <ActivitySheet
        visible={panel === 'activity'}
        onClose={() => setPanel(null)}
        activity={activity}
        elapsed={elapsed}
        host={{ id: hostId }}
        sessionId={id}
        onOpenAgent={(task) => {
          setPanel(null)
          router.push({
            pathname: '/subagent',
            params: { host: hostId, id, taskId: task.taskId, toolUseId: task.toolUseId ?? '' },
          })
        }}
        stopKey={stopKey}
        onStopTurn={() => {
          // 和「停止这段会话」一样：停下来就不再自动追加，排队的内容回到输入框由用户决定要不要发。
          if (state.turnActive && stopGeneration()) withdrawQueued()
        }}
        launching={teamLaunching}
        onOpenMember={(team, member) => {
          setPanel(null)
          router.push({
            pathname: '/member',
            params: {
              host: hostId, id, agent: member.id, incarnationId: team.incarnationId,
              ...(member.sessionId && { memberSessionId: member.sessionId }),
            },
          })
        }}
      />
      <MessageMenu
        item={selected?.item ?? null}
        layout={selected?.layout ?? null}
        actions={selected ? messageActions(selected.item) : []}
        onAction={runMessageAction}
        onClose={() => {
          if (!menuBusy && activeMenu.current?.selection === selected) dismissMessageMenu()
        }}
      />
      <RenameSheet
        visible={panel === 'rename'}
        onClose={closePanel}
        value={titleDraft}
        onChange={setTitleDraft}
        busy={working}
        error={sheetError}
        onSave={() => void rename()}
      />
      <ConfirmSheet
        visible={panel === 'delete'}
        onClose={closePanel}
        title="删除这段会话？"
        message={local ? '这会删除本机保存的这段会话，并停止它的任务。' : '这会删除电脑上保存的这段会话，并停止它的任务。'}
        confirmLabel="删除"
        destructive
        busy={working}
        disabled={!client || (!!sheetError && !ready)}
        error={sheetError}
        onConfirm={() => void remove()}
      />
      <ConfirmSheet
        visible={panel === 'stop'}
        onClose={closePanel}
        title={teamWorking ? '停止团队？' : '停止这段会话？'}
        message={
          teamWorking
            ? '成员会停在当前步骤，已经改好的文件会保留。之后发一条消息，团队就从这里接着做。'
            : '当前生成和后台任务都会停下，已经改好的文件会保留。'
        }
        confirmLabel="停止"
        destructive
        disabled={!ready}
        error={sheetError || (!ready ? '恢复连接后才能停止。' : '')}
        onConfirm={() => {
          if (confirmedStopKey !== stopKey) {
            setSheetError('停止目标已变化，请关闭后重新确认。')
            return
          }
          if (stopGeneration(setSheetError)) {
            setPanel(null)
            // 停下来就不再自动追加：排队的内容回到输入框，由用户决定要不要发。
            withdrawQueued()
          }
        }}
      />
      {agy ? <AntigravitySheet
        visible={panel === 'run'}
        onClose={closePanel}
        view={agy}
        mode={state.permissionMode}
        model={state.runtimeModelId}
        workDir={session?.workDir ?? undefined}
        blocked={!ready || workspaceMissing ? '请等待会话恢复' : state.configPending ? '等待确认' : undefined}
        error={sheetError}
        onChange={message => {
          if (transport.current?.state.antigravity === agy && runtimeAllows(agy, message)) dispatch(message, setSheetError)
        }}
      /> : <RunSheet
        visible={panel === 'run'}
        onClose={closePanel}
        client={client}
        mode={permissionMode as PermissionMode | undefined}
        onMode={(mode: PermissionMode) => {
          cancelFirstTask(handoff.current)
          dispatch({ type: 'set_permission_mode', mode }, setSheetError)
        }}
        runtime={runtime}
        ordinaryProvider={state.runtimeOrdinaryProvider ?? (restoredProvider && restoredProvider.kind === 'ordinary')}
        editRevision={restoring ? editRevision : state.runtimeEditRevision}
        refreshEpoch={workbenchEpoch + runtimeRefresh}
        onRuntimeInvalid={() => {
          if (!runtime || state.requestedRuntime || state.configPending || unverifiedProvider || inputRouteChanged()) return
          cancelFirstTask(handoff.current)
          transport.current?.invalidateRuntime(runtime)
        }}
        onRuntime={(value, model, ordinaryProvider, editRevision) => {
          if (workbenchClient !== client || inputRouteChanged()) return
          cancelFirstTask(handoff.current)
          if (dispatch({ type: 'set_runtime_config', ...value }, setSheetError, { ordinaryProvider, editRevision })) {
            if (workbench?.legacyPair && ordinaryProvider) setProviderCheck(undefined)
            if (state.error?.code === 'RUNTIME_CONFIG_INVALID' && error === state.error.message) setError('')
            setChosenModel(
              nextChosenModel({ picked: model, appliedModelId: value.modelId, currentModelId: runtime?.modelId, chosen: chosenModel })
            )
          }
        }}
        lean={lean}
        disabled={{
          ...(modeUnavailable ? { mode: modeUnavailable } : {}),
          ...(busy || state.configPending || !ready
            ? { runtime: modeUnavailable ?? '这一轮结束后才能切换。' }
            : {}),
        }}
        warning={
          backgroundCount
            ? `换模型会重启执行环境，正在跑的 ${backgroundCount} 项后台任务会停下。`
            : undefined
        }
        error={sheetError}
        workDir={session?.workDir ?? undefined}
      />}
      <SelectTextSheet
        visible={panel === 'select'}
        onClose={closePanel}
        text={selectText}
        onCopy={() => {
          setPanel(null)
          copy(selectText)
        }}
      />
      {rewindPreview?.retryOnly && !rewindPreview.materials ? (
        <Sheet visible={panel === 'edit'} onClose={closePanel} title="已回退，修改内容未送达">
          <Input variant="card" value={editText} accessibilityLabel="修改后的消息" multiline onChangeText={changeEditText} />
          <InlineError text={editBlocked || sheetError} />
          <Button title="发送修改内容" disabled={!!editBlocked || !editText.trim()} onPress={() => void resendEdit()} />
        </Sheet>
      ) : <EditResendSheet
        visible={panel === 'edit' && !!rewindPreview}
        onClose={() => {
          if (rewindPreview && (activeEdit.current?.target === rewindPreview.target || handoff.current.edit?.target === rewindPreview.target)) closePanel()
        }}
        value={editText}
        onChange={changeEditText}
        materials={rewindPreview?.materials}
        onReplace={changeEditMaterial}
        onReview={canReviewEdit ? () => void changeEditMaterial() : undefined}
        retryOnly={rewindPreview?.retryOnly}
        removed={rewindPreview?.conversation.messagesRemoved ?? 0}
        busy={working || checkingEdit}
        disabled={!!editBlocked || !!rewindPreview?.submitted || checkingEdit}
        submitted={rewindPreview?.submitted}
        disabledReason={canReviewEdit ? '连接已恢复，请重新核对回退范围。' : editBlocked}
        error={sheetError}
        onConfirm={() => void resendEdit()}
      />}
    </ScreenView>
    </ToolImageLoaderContext.Provider>
  )
}
