import { BackgroundTaskOutput } from '@/components/activity/BackgroundTaskOutput'
import { disclosureKeyFor, getDisclosure } from '@/lib/disclosureMemory'
import { ScheduledTaskCard } from '@/components/tasks/ScheduledTaskCard'
import { ScheduledTaskTrigger } from '@/components/tasks/ScheduledTaskTrigger'
import { parseScheduledTaskResult } from '@/lib/scheduledTask'
import { openSideChat } from '@/lib/workspace/openSideChat'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { ConversationImageGalleryContext } from '@/components/chat/conversationImageGallery'
import { resolveConversationImages } from '@/components/chat/conversationImages'
import { getServerBaseUrl, isDesktopRuntime } from '@/lib/desktopRuntime'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { Component, useRef, useEffect, useId, useMemo, memo, useState, useCallback, useDeferredValue, useLayoutEffect, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { ArrowDown, BookMarked, Bot, CheckCircle2, ChevronDown, ChevronRight, CircleStop, FileStack, Settings, Target, Undo2, XCircle } from 'lucide-react'
import { ApiError } from '../../api/client'
import { teamsApi } from '../../api/teams'
import { sessionsApi, type SessionRewindMode, type SessionRewindResponse, type SessionTurnCheckpoint, type WorkspaceChangedFile } from '../../api/sessions'
import {
  approvalConnectionReady, canReplaceUnconfirmedUserMessage, getPendingPermission, hasPendingPermissionRequests,
  listPendingPermissions, useChatStore, usesNativeAgent, type PendingPermission, type PerSessionState,
} from '../../stores/chatStore'
import { BrowserActivityCard } from '../workspace/BrowserActivityCard'
import { captureBranchTabVisit, useSessionStore } from '../../stores/sessionStore'
import { useSideChatStore } from '../../stores/sideChatStore'
import { useWorkspaceChatContextStore } from '../../stores/workspaceChatContextStore'
import { useWorkspaceStore, type WorkspaceOrigin } from '../../stores/workspaceStore'
import { useTabStore } from '../../stores/tabStore'
import { memorySettingsLink } from '@/lib/memoryNavigation'
import { teamIdentityKey, teamTaskWindowsForSnapshot, useTeamStore } from '../../stores/teamStore'
import { interruptedTeamNameOf, useTeamPlanStore } from '../../stores/teamPlanStore'
import { useUIStore } from '../../stores/uiStore'
import { useChatAppearanceStore } from '../../stores/chatAppearanceStore'
import { t as translateNow, useTranslation } from '../../i18n'
import { goalWaitingReason } from '../../../../src/shared/goalCommandOutput'
import { prefersSelectionMenuAbove } from '../../stores/selectionMenuPlacementStore'
import type { TranslationKey } from '../../i18n/locales/en'
import { UserMessage } from './UserMessage'
import { AssistantMessage } from './AssistantMessage'
import { ExpertiseReview } from '../expertise/ExpertiseReview'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCallBlock } from './ToolCallBlock'
import {
  ToolCallGroup,
  type OpenAgentRunPayload,
  type ResolveAgentActivityTarget,
} from './ToolCallGroup'
import { toolResultForCall, type ActivityStep, type ToolResultMap } from './activityGroupModel'
import { ToolResultBlock } from './ToolResultBlock'
import { PermissionDialog } from './PermissionDialog'
import { MagpieConnectionHint, isCliApiErrorText } from './MagpieConnectionHint'
import { AskUserQuestion } from './AskUserQuestion'
import { RenderItemBoundary } from './RenderItemBoundary'
import { StreamingIndicator } from './StreamingIndicator'
import { InlineTaskSummary } from './InlineTaskSummary'
import { CurrentTurnChangeCard } from './CurrentTurnChangeCard'
import {
  captureRewindState, describeRewindResult, getApiErrorMessage, hasActiveTeamWork, isCurrentRewind, isRewindHostCurrent,
  isRewindPanelCurrent, previewTurnRewind, reloadRewoundHistory, retryRewoundHistory, RewindOutcomeUnknownError,
  rewindToTurnCheckpoint, supportsTurnRewind, type RewindState,
} from './turnRewind'
import { restoreUserMessageDraft, useUserMessageEditResend, type EditableTurnCard } from './useUserMessageEditResend'
import { createUserMessageEditDraft } from './userMessageEdit'
import type { UserMessageEditAction } from './UserMessage'
import { WorkspaceChangesFallback } from '@/components/chat/WorkspaceChangesFallback'
import { AgentTeamsInlineCard } from '../agentTeams/AgentTeamsSummary'
import { MEMBER_AVATARS, memberAccentColor } from '../agentTeams/agentTeamsAvatars'
import {
  endedPhase,
  getMemberAvatarKey,
  resolveTeamMemberIdentity,
  snapshotWithHistoricalMembers,
} from '../agentTeams/agentTeamsModel'
import {
  buildConversationNavigationItems,
  ConversationNavigator,
  type ConversationNavigationItem,
  type ConversationNavigationMode,
} from './ConversationNavigator'
import type { AgentTaskNotification, BackgroundAgentTask, UIMessage } from '../../types/chat'
import type { TeamDetail, TeamWorkbenchSnapshot } from '../../types/team'
import { formatTokenCount } from '../../lib/formatTokenCount'
import { formatDurationMs, hasRunningBackgroundTasks as hasAnyRunningBackgroundTasks } from '../../lib/backgroundTasks'
import { buildTurnCompletionByMessageId, type TurnCompletion } from '../../lib/turnCompletion'
import type { TurnOutputEvidence } from '../../lib/assistantOutputTargets'
import { isTouchH5Document } from '../../lib/touchH5'
import { findChatRenderTarget, toolIssuerUuid, type ChatNavigationTarget, type ChatRenderTarget } from '../../lib/trajectory/chatTarget'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import {
  EMPTY_TEAM_LIFECYCLE_CURSOR,
  isTeamLifecycleScopedAt,
  updateTeamLifecycleCursor,
} from '../../lib/teamLifecycleScope'
import { Spinner } from '@/components/ui/Spinner'
import { Button } from '@/components/ui/Button'
import { ActionDialog, type ActionDialogAction } from '@/components/ui/ActionDialog'
import { clearWindowSelection, getSelectionPopoverPosition, useSelectionPopoverDismiss } from '../../hooks/useSelectionPopoverDismiss'
import {
  getHeightsForSession,
  getMetricsForSession,
  type VirtualRenderItemMetric,
} from './virtualHeightCache'
import {
  notifyConversationFindContentChanged,
  registerConversationFindController,
  type ConversationFindController,
} from '../search/conversationFindBridge'

type ToolCall = Extract<UIMessage, { type: 'tool_use' }>
type ToolResult = Extract<UIMessage, { type: 'tool_result' }>
type MemoryEvent = Extract<UIMessage, { type: 'memory_event' }>
type GoalEvent = Extract<UIMessage, { type: 'goal_event' }>
type BackgroundTaskEvent = Extract<UIMessage, { type: 'background_task' }>
type CompactSummaryEvent = Extract<UIMessage, { type: 'compact_summary' }>

type RenderItem =
  /**
   * One contiguous activity run. `steps` is the run in transcript order —
   * thinking blocks included — and `toolCalls` is the tools-only projection the
   * agent/image/memory renderers still work from.
   */
  | { kind: 'tool_group'; toolCalls: ToolCall[]; steps: ActivityStep[]; id: string }
  | { kind: 'message'; message: UIMessage; skipToolResult?: boolean }
  /**
   * Stands in for the TeamCreate call so the transcript records that this turn
   * handed work to a team, without expanding into the workbench inline.
   */
  | {
      kind: 'team_card'
      id: string
      teamName: string
      startedAt: number
      endedAt?: number
      /** Its lead deleted it, which it does once the work is done. */
      deletedByLead?: boolean
      coordinationToolCalls: ToolCall[]
    }

type RenderModel = {
  renderItems: RenderItem[]
  toolResultMap: ToolResultMap
  reusedToolUseIds: ReadonlySet<string>
  childToolCallsByParent: Map<string, ToolCall[]>
  /**
   * Unresolved AskUserQuestion tool_use ids followed by a user message. The user
   * has already spoken past that question, so no live permission request can
   * still be on its way to it — the card is history, not a prompt.
   */
  supersededAskUserQuestionIds: ReadonlySet<string>
}

type RewindTurnTarget = {
  messageId: string
  /** The prompt's own transcript id; a live prompt has none until history reloads. */
  transcriptMessageId?: string
  /** Replay can still be outstanding after the CLI consumed this prompt. */
  awaitingReplay?: boolean
  userMessageIndex: number
  content: string
  expectedContent: string
  attachments?: Extract<UIMessage, { type: 'user_text' }>['attachments']
  sessionReferences?: Extract<UIMessage, { type: 'user_text' }>['sessionReferences']
}

type BranchableMessageTarget = {
  uiMessageId: string
  transcriptMessageId: string
}

type TurnChangeCardModel = {
  target: RewindTurnTarget
  checkpoint: SessionTurnCheckpoint
  lastUserMessageId?: string
  workDir: string | null
  isLatest: boolean
}

type TurnUndo = {
  source: RewindState
  card: TurnChangeCardModel
  controller?: AbortController
  preview?: SessionRewindResponse
  previewError?: string
}

const EMPTY_TURN_CHANGE_CARDS: TurnChangeCardModel[] = []

type ChatMessageRole = 'user' | 'assistant'

type ChatSelectionState = {
  text: string
  x: number
  y: number
}

type SelectionPointer = {
  clientX: number
  clientY: number
}

// Business errors whose raw message carries evidence worth keeping under the
// translated explanation (e.g. what the stream received before it was cut).
const BUSINESS_ERRORS_WITH_RAW_DETAIL: ReadonlySet<string> = new Set([
  'upstream_stream_interrupted',
])

const CHAT_SELECTION_MENU_OFFSET = 10
const CHAT_SELECTION_MENU_WIDTH = 360
const CHAT_SELECTION_MENU_HEIGHT = 44

function getElementForNode(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
}

function getChatSelectionPosition(
  range: Range,
  root: HTMLElement,
  selection: Selection,
  pointer: { clientX: number; clientY: number },
) {
  return getSelectionPopoverPosition(range, root, {
    menuWidth: CHAT_SELECTION_MENU_WIDTH,
    menuHeight: CHAT_SELECTION_MENU_HEIGHT,
    offset: CHAT_SELECTION_MENU_OFFSET,
    fallbackPointer: pointer,
    selectionFocus: { node: selection.focusNode, offset: selection.focusOffset },
    // Read from the store: the settled-selection listener that calls this is not
    // a render, so there is no hook to subscribe with.
    preferAbove: prefersSelectionMenuAbove(),
  })
}

function getChatSelectionFromContainer(
  root: HTMLElement | null,
  pointer: SelectionPointer,
): ChatSelectionState | null {
  if (!root) return null
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null

  const range = selection.getRangeAt(0)
  const startElement = getElementForNode(range.startContainer)
  const endElement = getElementForNode(range.endContainer)
  if (!startElement || !endElement || !root.contains(startElement) || !root.contains(endElement)) {
    return null
  }

  const text = selection.toString().trim()
  if (!text) return null

  return {
    ...getChatSelectionPosition(range, root, selection, pointer),
    text,
  }
}

function getSelectionPointer(event: SelectionPointer): SelectionPointer {
  return {
    clientX: event.clientX,
    clientY: event.clientY,
  }
}

function isPrimarySelectionPointer(event: Pick<PointerEvent, 'button' | 'ctrlKey' | 'pointerType'>) {
  return event.button === 0 && !(event.pointerType === 'mouse' && event.ctrlKey)
}

function isKeyboardSelectionKey(event: KeyboardEvent) {
  return event.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
}

function ChatSelectionMenu({
  selection,
  onAdd,
  onSideChat,
  popoverRef,
}: {
  selection: ChatSelectionState | null
  onAdd: () => void
  onSideChat?: () => void
  popoverRef: { current: HTMLDivElement | null }
}) {
  const t = useTranslation()
  if (!selection) return null
  return createPortal(
    <div ref={popoverRef} role="toolbar" aria-label={t('chat.selectionActions')}
      onMouseDown={event => { if (event.button === 0 && !event.ctrlKey) event.preventDefault() }}
      className="fixed z-[var(--z-popover)] inline-flex max-w-[calc(100vw-24px)] items-center rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-overlay)]"
      style={{ left: selection.x, top: selection.y }}>
      <Button variant="ghost" onClick={onAdd}>{t('chat.addSelectionToChat')}</Button>
      {onSideChat && <Button variant="ghost" onClick={onSideChat}>{t('chat.askSelectionInSideChat')}</Button>}
    </div>, document.body,
  )
}

function getCompactSummaryTitle(message: CompactSummaryEvent, t: ReturnType<typeof useTranslation>) {
  if (message.trigger === 'auto') return t('chat.compactSummary.autoTitle')
  if (message.trigger === 'manual') return t('chat.compactSummary.manualTitle')
  if (!message.title || message.title === 'Context compacted' || message.title === 'Conversation compacted') {
    return t('chat.compactSummary.title')
  }
  return message.title
}

function formatCompactElapsed(elapsedMs: number) {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`
}

/**
 * Live meta for a running compaction: time since the divider appeared (its
 * timestamp is the compaction start) and how much summary has streamed so far.
 * Without it a slow compaction looks hung for minutes.
 */
function CompactingProgressMeta({ startedAt, outputChars }: { startedAt?: number; outputChars?: number }) {
  const t = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (startedAt === undefined) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  const parts = [
    startedAt !== undefined ? formatCompactElapsed(now - startedAt) : null,
    outputChars ? t('chat.compactSummary.generated', { count: formatTokenCount(outputChars) }) : null,
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return null
  return (
    <span data-testid="compact-progress" className="shrink-0 whitespace-nowrap text-[12px] font-normal tabular-nums text-[var(--color-text-tertiary)]">
      {parts.map((part) => (
        <span key={part}>
          <span aria-hidden="true"> · </span>
          {part}
        </span>
      ))}
    </span>
  )
}

function CompactStatusDivider({ message, state }: { message?: CompactSummaryEvent; state: 'compacting' | 'complete' }) {
  const t = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const hasSummary = Boolean(message?.summary?.trim())
  const meta = [
    message?.trigger ? t(`chat.compactSummary.trigger.${message.trigger}` as TranslationKey) : null,
    typeof message?.preTokens === 'number'
      ? t('chat.compactSummary.tokens', { count: formatTokenCount(message.preTokens) })
      : null,
    typeof message?.messagesSummarized === 'number'
      ? t('chat.compactSummary.messages', { count: String(message.messagesSummarized) })
      : null,
  ].filter((item): item is string => Boolean(item))
  const hasDetails = hasSummary || meta.length > 0
  const title = state === 'compacting'
    ? t('chat.compactSummary.compacting')
    : message
      ? getCompactSummaryTitle(message, t)
      : t('chat.compactSummary.title')

  return (
    <section data-testid="compact-status-divider" className="my-4 w-full px-1">
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--color-border)]" aria-hidden="true" />
        <button
          type="button"
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => hasDetails && setExpanded((value) => !value)}
          disabled={!hasDetails}
          className="group inline-flex min-h-8 max-w-[min(78vw,520px)] items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-1 text-[13px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] disabled:cursor-default disabled:hover:text-[var(--color-text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
        >
          {state === 'compacting' ? (
            <Spinner size={16} className="text-[var(--color-text-tertiary)]" />
          ) : (
            <FileStack size={16} strokeWidth={2.05} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate font-medium text-[var(--color-text-primary)]">
            {title}
          </span>
          {state === 'compacting' && (
            <CompactingProgressMeta startedAt={message?.timestamp} outputChars={message?.outputChars} />
          )}
        </button>
        <div className="h-px flex-1 bg-[var(--color-border)]" aria-hidden="true" />
      </div>
      {hasDetails && expanded && (
        <div className="mx-auto mt-1.5 w-full max-w-[620px] rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-3 py-2">
          {meta.length > 0 && (
            <div className="mb-1.5 flex flex-wrap gap-x-2 gap-y-1 text-[11px] font-medium text-[var(--color-text-tertiary)]">
              {meta.map((item) => <span key={item}>{item}</span>)}
            </div>
          )}
          {message?.summary && (
            <div className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--color-text-secondary)]">
              {message.summary}
            </div>
          )}
          </div>
      )}
    </section>
  )
}

function GoalEventCard({ message }: { message: GoalEvent }) {
  const t = useTranslation()
  const detailsId = useId()
  const [expanded, setExpanded] = useState(true)
  const titleKey = `chat.goalEvent.${message.action === 'status' ? 'statusTitle' : message.action}` as TranslationKey
  const title = t(titleKey) === titleKey ? t('chat.goalEvent.message') : t(titleKey)
  const metaDetails = [
    message.status ? t('chat.goalEvent.statusValue', { value: message.status }) : null,
    message.budget ? t('chat.goalEvent.budget', { value: message.budget }) : null,
    message.continuations ? t('chat.goalEvent.continuations', { value: message.continuations }) : null,
  ].filter((detail): detail is string => detail !== null)

  return (
    <div className="mb-2">
      <div
        data-testid="goal-event-card"
        className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-memory-border)] bg-[var(--color-memory-surface)]"
      >
        <button
          type="button"
          data-chat-disclosure="true"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
          className="flex w-full items-center gap-2 rounded-t-[var(--radius-lg)] px-3 py-2 text-left transition-colors aria-[expanded=false]:rounded-b-[var(--radius-lg)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-border-focus)]"
        >
          {expanded ? (
            <ChevronDown size={15} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
          ) : (
            <ChevronRight size={15} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
          )}
          <Target size={15} className="shrink-0 text-[var(--color-memory-accent)]" strokeWidth={2.25} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--color-text-primary)]">
            {title}
          </span>
          {message.status ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--color-text-tertiary)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-memory-accent)]" aria-hidden="true" />
              {message.status}
            </span>
          ) : null}
        </button>

        <div id={detailsId} hidden={!expanded} className="border-t border-[var(--color-border)] px-3 py-2.5">
          {expanded && (
            <div className="space-y-1.5">
              {message.objective ? (
                <div className="line-clamp-2 rounded-[var(--radius-md)] px-2 py-1 text-[12px] leading-5 text-[var(--color-text-secondary)]">
                  {t('chat.goalEvent.objective', { value: message.objective })}
                </div>
              ) : message.message ? (
                <div className="whitespace-pre-wrap rounded-[var(--radius-md)] px-2 py-1 text-[12px] leading-5 text-[var(--color-text-secondary)]">
                  {message.message}
                </div>
              ) : null}
              {metaDetails.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 px-2 pt-0.5">
                  {metaDetails.map((detail) => (
                    <span
                      key={detail}
                      className="rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-text-secondary)]"
                    >
                      {detail}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function GoalStatusDivider({ message }: { message: GoalEvent }) {
  const t = useTranslation()
  const waitingTeam = message.status === 'waiting_team'
  const reason = waitingTeam
    ? t('chat.goalEvent.waitingReason', { value: goalWaitingReason(message.message) || t('chat.goalEvent.moreWorkRequired') })
    : message.message?.replace(/^Goal continuing:\s*/i, '').trim()

  return (
    <section data-testid={waitingTeam ? 'goal-waiting-divider' : 'goal-continuation-divider'} className="my-4 w-full px-1">
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--color-border)]" aria-hidden="true" />
        <div className={`inline-flex min-h-8 max-w-[min(78vw,620px)] items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-1 text-[13px] font-medium text-[var(--color-text-secondary)] ${waitingTeam ? 'min-w-0 flex-wrap justify-center' : ''}`}>
          <Target size={16} strokeWidth={2.1} className="shrink-0 text-[var(--color-memory-accent)]" aria-hidden="true" />
          <span className={waitingTeam
            ? 'shrink-0 rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-1.5 font-semibold text-[var(--color-on-warning-container)]'
            : 'shrink-0 font-semibold text-[var(--color-text-primary)]'}
          >
            {waitingTeam ? t('chat.activeGoal.waitingTeam') : t('chat.goalEvent.continuing')}
          </span>
          {reason ? (
            <span
              className={`min-w-0 text-[12px] text-[var(--color-text-tertiary)] ${waitingTeam ? 'text-center [overflow-wrap:anywhere]' : 'truncate'}`}
              title={reason}
            >
              {reason}
            </span>
          ) : null}
        </div>
        <div className="h-px flex-1 bg-[var(--color-border)]" aria-hidden="true" />
      </div>
    </section>
  )
}

function BackgroundTaskEventCard({ message, sessionId }: { message: BackgroundTaskEvent; sessionId?: string | null }) {
  const t = useTranslation()
  const { task } = message
  const isRunning = task.status === 'running'
  const isFailed = task.status === 'failed'
  const isStopped = task.status === 'stopped'
  const duration = formatDurationMs(task.usage?.durationMs, t)
  const detail = task.summary || task.lastToolName || task.description || task.outputFile || task.taskId
  const label = getBackgroundTaskLabel(task.taskType, t)

  return (
    <div className="mb-2">
      <div
        data-testid="background-task-event-card"
        data-status={task.status}
        className="flex min-w-0 items-start gap-2 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-3 py-2"
      >
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
          {isRunning ? (
            <Spinner size={15} className="text-[var(--color-info)]" />
          ) : isFailed ? (
            <XCircle size={15} strokeWidth={2.25} className="text-[var(--color-error)]" aria-hidden="true" />
          ) : isStopped ? (
            <CircleStop size={15} strokeWidth={2.25} className="text-[var(--color-text-tertiary)]" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={15} strokeWidth={2.25} className="text-[var(--color-success)]" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <Bot size={14} strokeWidth={2.25} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
            <span className="shrink-0 text-[12px] font-medium text-[var(--color-text-primary)]">
              {label}
            </span>
            <span className="shrink-0 text-[11px] text-[var(--color-text-tertiary)]">
              {t(`chat.backgroundAgents.status.${task.status}`)}
            </span>
            {task.usage?.totalTokens ? (
              <span className="hidden shrink-0 text-[11px] text-[var(--color-text-tertiary)] sm:inline">
                {t('chat.backgroundAgents.tokens', { count: formatTokenCount(task.usage.totalTokens) })}
              </span>
            ) : null}
            {duration ? (
              <span className="hidden shrink-0 text-[11px] text-[var(--color-text-tertiary)] sm:inline">
                {duration}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate text-[12px] leading-5 text-[var(--color-text-secondary)]">
            {detail}
          </div>
          {sessionId && task.taskType === 'local_bash' && task.taskId && (
            <BackgroundTaskOutput sessionId={sessionId} taskId={task.taskId} toolUseId={task.toolUseId} running={isRunning} />
          )}
        </div>
      </div>
    </div>
  )
}

function isAgentBackgroundTaskMessage(message: UIMessage): boolean {
  if (message.type !== 'background_task') return false
  if (
    message.task.taskType === 'local_agent' ||
    message.task.taskType === 'remote_agent' ||
    message.task.taskType === 'dream'
  ) {
    return true
  }
  return /^Agent (?:(?:"[^"]+" )?(completed|was stopped)|(?:"[^"]+" )?failed(?::|$))/.test(
    message.task.summary ?? '',
  )
}

function getBackgroundTaskLabel(
  taskType: string | undefined,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  if (taskType === 'local_bash') return t('chat.backgroundTasks.command')
  if (taskType === 'local_workflow') return t('chat.backgroundTasks.workflow')
  return t('chat.backgroundTasks.task')
}

function SelectableChatMessage({
  sessionId,
  messageId,
  role,
  content,
  children,
}: {
  sessionId?: string | null
  messageId: string
  role: ChatMessageRole
  content: string
  children: ReactNode
}) {
  const isLean = useSessionStore(state => state.sessions.some(session => session.id === sessionId && session.agentProfile === 'lean'))
  const native = useChatStore(state => !!sessionId && usesNativeAgent(state.sessions[sessionId]))
  const rootRef = useRef<HTMLDivElement>(null)
  const selectionMenuRef = useRef<HTMLDivElement>(null)
  const lastSelectionPointerRef = useRef<SelectionPointer | null>(null)
  const selectionGestureEpochRef = useRef(0)
  const selectionStartedInsideRef = useRef(false)
  const selectionUpdateAuthorizedRef = useRef(false)
  const selectionUpdateFrameRef = useRef<number | null>(null)
  const addReference = useWorkspaceChatContextStore((state) => state.addReference)
  const [selectionMenu, setSelectionMenu] = useState<(ChatSelectionState & { sessionId: string }) | null>(null)
  const currentSelectionMenu = selectionMenu?.sessionId === sessionId ? selectionMenu : null
  const t = useTranslation()
  const sourceName = role === 'assistant'
    ? t('chat.assistantMessageReference')
    : t('chat.userMessageReference')

  const cancelPendingSelectionMenuUpdate = useCallback(() => {
    selectionGestureEpochRef.current += 1
    if (selectionUpdateFrameRef.current !== null) {
      window.cancelAnimationFrame(selectionUpdateFrameRef.current)
      selectionUpdateFrameRef.current = null
    }
  }, [])

  // A transcript entry can have the same id and content in multiple sessions.
  // Invalidate its gesture before another frame can commit into the new session.
  useLayoutEffect(() => {
    cancelPendingSelectionMenuUpdate()
    setSelectionMenu(null)
    lastSelectionPointerRef.current = null
    selectionStartedInsideRef.current = false
    selectionUpdateAuthorizedRef.current = false
  }, [cancelPendingSelectionMenuUpdate, content, messageId, sessionId])

  const dismissSelectionMenu = useCallback(() => {
    setSelectionMenu(null)
  }, [])

  const queueSelectionMenuUpdate = useCallback((pointer?: SelectionPointer) => {
    if (pointer) lastSelectionPointerRef.current = pointer

    if (selectionUpdateFrameRef.current !== null) {
      window.cancelAnimationFrame(selectionUpdateFrameRef.current)
    }

    const gestureEpoch = selectionGestureEpochRef.current
    selectionUpdateFrameRef.current = window.requestAnimationFrame(() => {
      if (gestureEpoch !== selectionGestureEpochRef.current) {
        selectionUpdateFrameRef.current = null
        return
      }
      selectionUpdateFrameRef.current = window.requestAnimationFrame(() => {
        selectionUpdateFrameRef.current = null
        if (gestureEpoch !== selectionGestureEpochRef.current || !selectionUpdateAuthorizedRef.current) return

        const root = rootRef.current
        const rootRect = root?.getBoundingClientRect()
        const fallbackPointer = lastSelectionPointerRef.current ?? {
          clientX: (rootRect?.left ?? 0) + 24,
          clientY: (rootRect?.top ?? 0) + 24,
        }
        const selection = getChatSelectionFromContainer(root, fallbackPointer)
        setSelectionMenu(selection && sessionId ? { ...selection, sessionId } : null)
      })
    })
  }, [sessionId])

  useEffect(() => {
    return () => {
      if (selectionUpdateFrameRef.current !== null) {
        window.cancelAnimationFrame(selectionUpdateFrameRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      cancelPendingSelectionMenuUpdate()
      const root = rootRef.current
      const target = event.target
      const startsInside = isPrimarySelectionPointer(event)
        && target instanceof Node
        && Boolean(root?.contains(target))
      selectionStartedInsideRef.current = startsInside
      selectionUpdateAuthorizedRef.current = startsInside
      if (startsInside) lastSelectionPointerRef.current = getSelectionPointer(event)
    }

    const handlePointerUp = (event: PointerEvent) => {
      if (!selectionStartedInsideRef.current || !isPrimarySelectionPointer(event)) return
      selectionStartedInsideRef.current = false
      selectionUpdateAuthorizedRef.current = true
      queueSelectionMenuUpdate(getSelectionPointer(event))
    }

    const handleSelectionChange = () => {
      if (selectionStartedInsideRef.current || !selectionUpdateAuthorizedRef.current) return
      queueSelectionMenuUpdate()
    }

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!isKeyboardSelectionKey(event)) return
      cancelPendingSelectionMenuUpdate()
      lastSelectionPointerRef.current = null
      selectionStartedInsideRef.current = false
      selectionUpdateAuthorizedRef.current = true
      queueSelectionMenuUpdate()
    }

    const handleContextMenu = () => {
      cancelPendingSelectionMenuUpdate()
      selectionStartedInsideRef.current = false
      selectionUpdateAuthorizedRef.current = false
      setSelectionMenu(null)
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('pointerup', handlePointerUp, true)
    document.addEventListener('selectionchange', handleSelectionChange)
    document.addEventListener('keyup', handleKeyUp, true)
    document.addEventListener('contextmenu', handleContextMenu, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('pointerup', handlePointerUp, true)
      document.removeEventListener('selectionchange', handleSelectionChange)
      document.removeEventListener('keyup', handleKeyUp, true)
      document.removeEventListener('contextmenu', handleContextMenu, true)
    }
  }, [cancelPendingSelectionMenuUpdate, queueSelectionMenuUpdate])

  useSelectionPopoverDismiss({
    active: Boolean(currentSelectionMenu),
    popoverRef: selectionMenuRef,
    onDismiss: dismissSelectionMenu,
  })

  const addCurrentSelectionToChat = useCallback(() => {
    if (!sessionId || !currentSelectionMenu) return
    addReference(sessionId, {
      kind: 'chat-selection',
      path: `chat://${role}/${messageId}`,
      name: sourceName,
      quote: currentSelectionMenu.text,
      sourceRole: role,
      messageId,
    })
    setSelectionMenu(null)
    clearWindowSelection()
  }, [addReference, messageId, role, currentSelectionMenu, sessionId, sourceName])

  const askSelectionInSideChat = useCallback(() => {
    if (!sessionId || !currentSelectionMenu) return
    void openSideChat(sessionId, { reference: {
      kind: 'chat-selection', path: `chat://${role}/${messageId}`,
      name: sourceName, quote: currentSelectionMenu.text, sourceRole: role, messageId,
    } })
    setSelectionMenu(null)
    clearWindowSelection()
  }, [messageId, role, currentSelectionMenu, sessionId, sourceName])

  return (
    <div
      ref={rootRef}
      data-chat-selectable-message={role}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setSelectionMenu(null)
      }}
    >
      {children}
      {!native && <ChatSelectionMenu selection={currentSelectionMenu} onAdd={addCurrentSelectionToChat} onSideChat={isLean || getPhoneWorkspace() ? undefined : askSelectionInSideChat} popoverRef={selectionMenuRef} />}
    </div>
  )
}

function appendChildToolCall(
  childToolCallsByParent: Map<string, ToolCall[]>,
  parentToolUseId: string,
  toolCall: ToolCall,
) {
  const siblings = childToolCallsByParent.get(parentToolUseId)
  if (siblings) {
    siblings.push(toolCall)
  } else {
    childToolCallsByParent.set(parentToolUseId, [toolCall])
  }
}

function hasTeamMessageRouting(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      return hasTeamMessageRouting(JSON.parse(value))
    } catch {
      return false
    }
  }
  if (Array.isArray(value)) return value.some(hasTeamMessageRouting)
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const routing = record.routing
  if (routing && typeof routing === 'object') {
    const route = routing as Record<string, unknown>
    if (typeof route.sender === 'string' && typeof route.target === 'string') return true
  }
  return 'content' in record && hasTeamMessageRouting(record.content)
}

function getSendMessageTarget(value: unknown): string | null {
  if (typeof value === 'string') {
    try {
      return getSendMessageTarget(JSON.parse(value))
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const target = (value as Record<string, unknown>).to
  return typeof target === 'string' ? target : null
}

function isTeamCoordinationSendMessage(
  input: unknown,
  result: unknown,
  teamMemberNames: ReadonlySet<string> | undefined,
  allowRosterFallback: boolean,
): boolean {
  if (hasTeamMessageRouting(result)) return true
  if (!allowRosterFallback) return false
  const target = getSendMessageTarget(input)
  return target === '*' || Boolean(target && teamMemberNames?.has(target))
}

function parseRecordValue(value: unknown): Record<string, unknown> | null {
  if (isRecordValue(value)) return value
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecordValue(parsed) ? parsed : null
  } catch {
    return null
  }
}

function nestedStringField(value: unknown, field: string): string {
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = nestedStringField(item, field)
      if (nested) return nested
    }
    return ''
  }
  const record = parseRecordValue(value)
  if (!record) return ''
  const direct = record[field]
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  for (const child of [record.content, record.text]) {
    const nested = nestedStringField(child, field)
    if (nested) return nested
  }
  return ''
}

function explicitSuccessFlag(value: unknown): boolean | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = explicitSuccessFlag(item)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  const record = parseRecordValue(value)
  if (!record) return undefined
  if (typeof record.success === 'boolean') return record.success
  if ('content' in record) return explicitSuccessFlag(record.content)
  if ('text' in record) return explicitSuccessFlag(record.text)
  return undefined
}

function canSummarizeCoordinationResult(result: ToolResult | undefined): boolean {
  return !result || (!result.isError && explicitSuccessFlag(result.content) !== false)
}

function lifecycleToolSucceeded(result: ToolResult | undefined): boolean {
  return Boolean(result) && canSummarizeCoordinationResult(result)
}

function teamNameFromCreate(toolCall: ToolCall, result: ToolResult | undefined): string {
  const input = parseRecordValue(toolCall.input)
  // TeamCreate can uniquify a requested name. The successful result owns the
  // durable identity that the workbench will expose.
  for (const value of [nestedStringField(result?.content, 'team_name'), input?.team_name]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return translateNow('agentTeams.name')
}

function isExplicitTeamAgent(
  input: unknown,
  result: ToolResult | undefined,
  teamActive: boolean,
): boolean {
  const inputRecord = parseRecordValue(input)
  const inputTeamName = inputRecord?.team_name
  if (typeof inputTeamName === 'string' && inputTeamName.trim()) return true
  const inputName = inputRecord?.name
  if (teamActive && typeof inputName === 'string' && inputName.trim()) return true

  if (nestedStringField(result?.content, 'status') === 'teammate_spawned') return true
  if (typeof result?.content !== 'string') return false
  return /^\s*team_name:\s*\S+/m.test(result.content) && /^\s*name:\s*\S+/m.test(result.content)
}

function indexToolResults(messages: UIMessage[]) {
  const framesById = new Map<string, (ToolCall | ToolResult)[]>()
  const toolUseIds = new Set<string>()
  const reusedToolUseIds = new Set<string>()
  const ambiguousQuestionTools = new Set<string>()
  for (const row of messages) {
    if (row.type !== 'tool_use' && row.type !== 'tool_result') continue
    const id = row.toolUseId
    const frames = framesById.get(id)
    if (row.type === 'tool_use') {
      if (toolUseIds.has(id)) reusedToolUseIds.add(id)
      toolUseIds.add(id)
      // An earlier request or receipt cannot identify a member's answer.
      if (row.permissionRequestId && frames) ambiguousQuestionTools.add(id)
    }
    if (frames) frames.push(row)
    else framesById.set(id, [row])
  }

  const toolResultMap = new Map<string | ToolCall, ToolResult>()
  const matchedResults = new Set<ToolResult>()
  const bind = (call: ToolCall, receipt: ToolResult, open?: Set<ToolCall>) => {
    if (call.parentToolUseId !== receipt.parentToolUseId || call.originalToolUseId !== receipt.originalToolUseId) return
    open?.delete(call)
    toolResultMap.set(reusedToolUseIds.has(call.toolUseId) ? call : call.toolUseId, receipt)
    matchedResults.add(receipt)
  }
  for (const [id, frames] of framesById) {
    if (frames.length < 2 || !toolUseIds.has(id) || typeof id !== 'string' || !id.trim()) continue
    // Most ids are one ordered pair. This is also the only shape eligible
    // for MCP external previews, even when a receipt names its issuer.
    const [first, second] = frames
    if (frames.length === 2 && first?.type === 'tool_use' && second?.type === 'tool_result') {
      if (second.sourceToolAssistantUUID === undefined || second.sourceToolAssistantUUID === toolIssuerUuid(first)) {
        bind(first, second)
      }
      continue
    }
    if (frames.some(row => row.type === 'tool_use' &&
      typeof row.toolName === 'string' && row.toolName.startsWith('mcp__'))) continue

    const byIssuer = new Map<string, ToolCall | null>()
    for (const call of frames) {
      if (call.type !== 'tool_use') continue
      const issuer = toolIssuerUuid(call)
      if (issuer) byIssuer.set(issuer, byIssuer.has(issuer) ? null : call)
    }
    const pending = new Map<string | undefined, Set<ToolCall>>()
    for (const row of frames) {
      const open = pending.get(row.parentToolUseId)
      if (row.type === 'tool_use') {
        if (toolResultForCall(row, toolResultMap)) continue
        if (open) open.add(row)
        else pending.set(row.parentToolUseId, new Set([row]))
        continue
      }
      // Legacy receipts can consume only a single outstanding call in
      // this parent. A specified issuer must never fall back to that guess.
      const issuer = row.sourceToolAssistantUUID
      if (issuer === undefined && open?.size !== 1) continue
      const call = issuer === undefined ? open?.values().next().value : byIssuer.get(issuer)
      if (call) bind(call, row, open)
    }
  }
  return { toolResultMap, matchedResults, toolUseIds, reusedToolUseIds, ambiguousQuestionTools }
}

export function buildRenderModel(
  messages: UIMessage[],
  activeAskUserQuestionToolUseId?: string | null,
  options: {
    pendingPermissions?: PendingPermission[]
    hideTeamCoordinationTools?: boolean
    teamMemberNames?: ReadonlySet<string>
    teamTaskWindows?: Array<{ startedAt: number; endedAt?: number }>
    teamName?: string
    teamStartedAt?: number
  } = {},
): RenderModel {
  const items: RenderItem[] = []
  const pendingById = new Map(options.pendingPermissions?.map(request => [request.requestId, request]))
  const renderedRequests = new Set<string>()
  const liveQuestionTools = new Set(options.pendingPermissions?.flatMap(request =>
    request.toolName === 'AskUserQuestion' ? [request.toolUseId ?? request.requestId] : []))
  const { toolResultMap, matchedResults, toolUseIds, reusedToolUseIds, ambiguousQuestionTools } = indexToolResults(messages)
  const childToolCallsByParent = new Map<string, ToolCall[]>()
  const lastUnresolvedAskUserQuestionIndexByToolUseId = new Map<string, number>()
  let lastUnresolvedAskUserQuestionIndex: number | null = null
  let transcriptTeamCursor = EMPTY_TEAM_LIFECYCLE_CURSOR
  let activeTeamCard: Extract<RenderItem, { kind: 'team_card' }> | undefined
  let pendingSteps: ActivityStep[] = []
  let pendingToolCount = 0
  let pendingAgentCount = 0

  const flushGroup = () => {
    if (pendingSteps.length === 0) return
    const steps = pendingSteps
    const toolCount = pendingToolCount
    pendingSteps = []
    pendingToolCount = 0
    pendingAgentCount = 0

    if (toolCount === 0) {
      // A run of pure reasoning has nothing to summarize into a header, so the
      // thinking blocks keep their standalone inline form.
      for (const step of steps) {
        if (step.kind === 'thinking') items.push({ kind: 'message', message: step.message })
      }
      return
    }

    const toolCalls = steps.flatMap((step) => (step.kind === 'tool' ? [step.toolCall] : []))
    items.push({
      kind: 'tool_group',
      toolCalls,
      steps,
      // Keyed off the first tool call, not the first step: a thinking block that
      // later gains tools must not remount the group under the reader.
      id: `group-${toolCalls[0]!.id}`,
    })
  }
  const appendRootToolCall = (toolCall: ToolCall) => {
    const nextIsAgent = toolCall.toolName === 'Agent'
    // Agent runs render as their own dispatch cards, so they never mix with
    // ordinary steps — including the thinking that preceded the dispatch.
    const pendingIsAgentGroup = pendingToolCount > 0 && pendingAgentCount === pendingToolCount
    const pendingBlocksAgent = nextIsAgent && pendingSteps.length > pendingAgentCount

    if (pendingBlocksAgent || (pendingToolCount > 0 && pendingIsAgentGroup !== nextIsAgent)) {
      flushGroup()
    }
    pendingSteps.push({ kind: 'tool', toolCall })
    pendingToolCount += 1
    if (nextIsAgent) pendingAgentCount += 1
  }
  const appendThinking = (message: Extract<UIMessage, { type: 'thinking' }>) => {
    if (pendingToolCount > 0 && pendingAgentCount === pendingToolCount) flushGroup()
    pendingSteps.push({ kind: 'thinking', message })
  }
  const ensureTeamCardForCoordination = (
    message: ToolCall,
    result: ToolResult | undefined,
  ) => {
    const input = parseRecordValue(message.input)
    const outputTeamName = nestedStringField(result?.content, 'team_name')
    const inputTeamName = typeof input?.team_name === 'string'
      ? input.team_name.trim()
      : ''
    const explicitTeamName = outputTeamName || inputTeamName
    if (
      activeTeamCard &&
      (!explicitTeamName || activeTeamCard.teamName === explicitTeamName)
    ) return activeTeamCard
    if (activeTeamCard) activeTeamCard = undefined

    const scopedTeamName = options.teamName?.trim() || ''
    const teamName = explicitTeamName || scopedTeamName
    if (!teamName) return undefined
    const usesDurableScope = !explicitTeamName || explicitTeamName === scopedTeamName

    flushGroup()
    activeTeamCard = {
      kind: 'team_card',
      id: `team-card-scope-${message.id}`,
      teamName,
      startedAt: usesDurableScope
        ? options.teamStartedAt ?? message.timestamp
        : message.timestamp,
      coordinationToolCalls: [],
    }
    items.push(activeTeamCard)
    return activeTeamCard
  }

  const hasTeamLifecycleEvidence = Boolean(options.teamTaskWindows?.length) || messages.some((msg) => (
    msg.type === 'tool_use' &&
    (msg.toolName === 'TeamCreate' || msg.toolName === 'TeamDelete') &&
    lifecycleToolSucceeded(toolResultForCall(msg, toolResultMap))
  ))
  // Two passes on purpose: a question is superseded by a user message *after*
  // it, so the last user message has to be known before judging any of them.
  let lastUserTextIndex = -1
  messages.forEach((msg, index) => {
    if (msg.type === 'user_text') lastUserTextIndex = index
  })
  const supersededAskUserQuestionIds = new Set<string>()
  messages.forEach((msg, index) => {
    if (
      msg.type === 'tool_use' &&
      msg.toolName === 'AskUserQuestion' &&
      !toolResultForCall(msg, toolResultMap)
    ) {
      lastUnresolvedAskUserQuestionIndexByToolUseId.set(msg.toolUseId, index)
      lastUnresolvedAskUserQuestionIndex = index
      if (lastUserTextIndex > index) supersededAskUserQuestionIds.add(msg.toolUseId)
    }
  })

  for (const msg of messages) {
    if (msg.type === 'permission_request' || (msg.type === 'tool_use' && msg.toolName === 'AskUserQuestion')) {
      const requestId = msg.type === 'permission_request' ? msg.requestId : msg.permissionRequestId
      const pending = requestId ? pendingById.get(requestId) : undefined
      // A stale row can precede or follow its replacement in restored history.
      if (pending) {
        if (msg.requestInstanceId !== pending.requestInstanceId || renderedRequests.has(pending.requestId)) continue
        renderedRequests.add(pending.requestId)
      }
      if (msg.type === 'tool_use' && requestId && (pending || ambiguousQuestionTools.has(msg.toolUseId))) {
        flushGroup()
        items.push({ kind: 'message', message: msg, skipToolResult: true })
        continue
      }
      if (msg.type === 'tool_use' && liveQuestionTools.has(msg.toolUseId) && !toolResultForCall(msg, toolResultMap)) continue
    }
    if (msg.type === 'assistant_text' && !msg.content.trim()) {
      continue
    }
    if (isAgentBackgroundTaskMessage(msg)) {
      continue
    }

    // An old answer sharing a forwarded question id must also stay out of
    // the standalone result cards, even if no request can claim it.
    if (msg.type === 'tool_result' && (matchedResults.has(msg) || ambiguousQuestionTools.has(msg.toolUseId))) {
      continue
    }
    if (msg.type === 'tool_result' && msg.parentToolUseId && toolUseIds.has(msg.parentToolUseId)) {
      continue
    }

    if (msg.type === 'tool_use') {
      if (msg.parentToolUseId && toolUseIds.has(msg.parentToolUseId)) {
        flushGroup()
        appendChildToolCall(childToolCallsByParent, msg.parentToolUseId, msg)
        continue
      }
      const toolResult = toolResultForCall(msg, toolResultMap)
      if (toolResult && parseScheduledTaskResult(msg.toolName, toolResult.content, toolResult.isError)) {
        flushGroup()
        items.push({ kind: 'message', message: msg })
        continue
      }
      let summarizedTeamDelete = false
      if (options.hideTeamCoordinationTools) {
        if (msg.toolName === 'TeamCreate' && lifecycleToolSucceeded(toolResult)) {
          transcriptTeamCursor = updateTeamLifecycleCursor(
            true,
            msg.timestamp,
          )
        } else if (msg.toolName === 'TeamDelete' && lifecycleToolSucceeded(toolResult)) {
          transcriptTeamCursor = updateTeamLifecycleCursor(
            false,
            msg.timestamp,
          )
          const deletedTeamCard = ensureTeamCardForCoordination(msg, toolResult)
          if (deletedTeamCard) {
            deletedTeamCard.endedAt = msg.timestamp
            deletedTeamCard.deletedByLead = true
            deletedTeamCard.coordinationToolCalls.push(msg)
            summarizedTeamDelete = true
          }
          // A later lifecycle can be present only in the durable workbench
          // window after transcript compaction. Do not attach that run's
          // coordination audit to the card from the lifecycle just deleted.
          activeTeamCard = undefined
        }

        const isTeamScopedAtMessage = isTeamLifecycleScopedAt(
          msg.timestamp,
          transcriptTeamCursor,
          options.teamTaskWindows,
        )
        const isTeamTask =
          (msg.toolName === 'TaskCreate' || msg.toolName === 'TaskUpdate') &&
          isTeamScopedAtMessage
        const explicitTeamAgent = msg.toolName === 'Agent' &&
          isExplicitTeamAgent(msg.input, toolResult, isTeamScopedAtMessage)
        const ambiguousTeamAgent = msg.toolName === 'Agent' &&
          isTeamScopedAtMessage &&
          !explicitTeamAgent &&
          msg.isPending === true
        const isTeamAgent = msg.toolName === 'Agent' && (
          explicitTeamAgent
        )
        const isTeamMessage = msg.toolName === 'SendMessage' && (
          isTeamScopedAtMessage ||
          isTeamCoordinationSendMessage(
            msg.input,
            toolResult?.content,
            options.teamMemberNames,
            !hasTeamLifecycleEvidence,
          )
        )

        // During an active Team lifecycle, a streamed Agent without
        // teammate identity is not yet classifiable: it can settle as a direct
        // SubAgent if `name` stays absent, or as a teammate once that identity
        // arrives. Keep it out of both projections during that partial state.
        if (ambiguousTeamAgent) continue

        // These records remain untouched in `messages` and `toolResultMap`.
        // The lead transcript projects them through the inline team card while
        // the workbench owns the roster, DAG, and communication presentation.
        // A failed coordination call stays visible because it changes what the
        // turn means and is not represented by successful workbench state.
        if (
          (isTeamTask || isTeamAgent || isTeamMessage) &&
          canSummarizeCoordinationResult(toolResult)
        ) {
          const teamCard = ensureTeamCardForCoordination(msg, toolResult)
          if (teamCard) {
            teamCard.coordinationToolCalls.push(msg)
            continue
          }
        }
      }
      if (summarizedTeamDelete) continue
      // The raw TeamCreate call and its JSON result say nothing a reader can
      // use; the team card in its place links to the workbench that does.
      if (
        options.hideTeamCoordinationTools &&
        msg.toolName === 'TeamCreate' &&
        canSummarizeCoordinationResult(toolResult)
      ) {
        flushGroup()
        // A lead leads one team at a time, so a new team means the previous
        // one ended, even when the host ended it (a cancelled or ended plan)
        // and no TeamDelete call here says so.
        if (activeTeamCard && activeTeamCard.endedAt === undefined) activeTeamCard.endedAt = msg.timestamp
        activeTeamCard = {
          kind: 'team_card',
          id: `team-card-${msg.id}`,
          teamName: teamNameFromCreate(msg, toolResult),
          startedAt: msg.timestamp,
          coordinationToolCalls: [],
        }
        items.push(activeTeamCard)
        continue
      }
      if (msg.toolName === 'AskUserQuestion') {
        const isResolved = Boolean(toolResult)
        const lastUnresolvedIndex = lastUnresolvedAskUserQuestionIndexByToolUseId.get(msg.toolUseId)
        if (!isResolved && lastUnresolvedIndex !== undefined && messages[lastUnresolvedIndex] !== msg) {
          continue
        }
        if (
          !isResolved &&
          activeAskUserQuestionToolUseId &&
          msg.toolUseId !== activeAskUserQuestionToolUseId
        ) {
          continue
        }
        if (
          !isResolved &&
          !activeAskUserQuestionToolUseId &&
          lastUnresolvedAskUserQuestionIndex !== null &&
          messages[lastUnresolvedAskUserQuestionIndex] !== msg
        ) {
          continue
        }
        flushGroup()
        items.push({ kind: 'message', message: msg })
      } else {
        appendRootToolCall(msg)
      }
    } else if (msg.type === 'thinking') {
      appendThinking(msg)
    } else if (msg.type === 'background_task' && msg.task.status === 'completed') {
      // The activity panel already lists every background task — agent-like ones
      // under SubAgents, the rest under Background Tasks — with live status and a
      // way into the full run. A card here repeating a finished one just buries
      // the conversation under status reports, and a long team session emits
      // dozens. Anything that did NOT finish cleanly still gets a card: a failure
      // or a stop changes what the turn means, and the panel can be closed.
      continue
    } else {
      flushGroup()
      items.push({ kind: 'message', message: msg })
    }
  }

  flushGroup()
  // A cold transcript can arrive after the live approval snapshot.
  for (const request of pendingById.values()) {
    const { requestId, requestInstanceId, toolName, toolUseId, input, displayName, agentId, description } = request
    if (renderedRequests.has(requestId)) continue
    const row = { id: `pending:${requestId}`, requestInstanceId, toolName, input, displayName, agentId, timestamp: 0 }
    const message: UIMessage = toolName === 'AskUserQuestion'
      ? { ...row, type: 'tool_use', toolUseId: toolUseId ?? requestId, permissionRequestId: requestId }
      : { ...row, type: 'permission_request', requestId, toolUseId, description }
    items.push({ kind: 'message', message, skipToolResult: true })
  }
  return { renderItems: items, toolResultMap, reusedToolUseIds, childToolCallsByParent, supersededAskUserQuestionIds }
}

function coordinationToolSummary(toolCall: ToolCall): string | null {
  const input = parseRecordValue(toolCall.input)
  if (!input) return null
  const values = toolCall.toolName === 'TaskCreate'
    ? [input.subject]
    : toolCall.toolName === 'TaskUpdate'
      ? [input.taskId, input.status, input.owner]
      : toolCall.toolName === 'Agent'
        ? [input.name, input.description]
        : toolCall.toolName === 'SendMessage'
          ? [input.to, input.message]
          : []
  const summary = values
    .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .join(' · ')
  return summary || null
}

function TeamCoordinationAudit({ toolCalls }: { toolCalls: ToolCall[] }) {
  const t = useTranslation()
  if (toolCalls.length === 0) return null

  return (
    <details
      data-testid="agent-teams-coordination-audit"
      className="mx-2 border-x border-b border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-3 py-1.5 text-[11px] text-[var(--color-text-secondary)]"
    >
      <summary className="cursor-pointer select-none font-medium text-[var(--color-text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]">
        {t('agentTeams.inline.coordination', { count: toolCalls.length })}
      </summary>
      <ol className="mt-2 space-y-1 border-t border-[var(--color-border)] pt-2">
        {toolCalls.map((toolCall) => {
          const summary = coordinationToolSummary(toolCall)
          return (
            <li key={toolCall.toolUseId} className="flex min-w-0 items-start gap-2">
              <code className="shrink-0 font-mono text-[11px] text-[var(--color-text-tertiary)]">
                {toolCall.toolName}
              </code>
              {summary ? <span className="min-w-0 break-words">{summary}</span> : null}
            </li>
          )
        })}
      </ol>
    </details>
  )
}

function teamTimestamp(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (!value) return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function teamCardForSnapshot(
  snapshot: TeamWorkbenchSnapshot | undefined,
  items: RenderItem[],
) {
  if (!snapshot) return undefined
  const startedAt = teamTimestamp(snapshot.team.createdAt)
  const deletedAt = teamTimestamp(snapshot.deletedAt)
  let match: Extract<RenderItem, { kind: 'team_card' }> | undefined
  let closestGap = Infinity
  for (const item of items) {
    if (item.kind !== 'team_card' || item.teamName !== snapshot.team.name) continue
    if (deletedAt !== undefined && deletedAt < item.startedAt) continue
    if (startedAt !== undefined && item.endedAt !== undefined && item.endedAt < startedAt) continue

    // TeamCreate and the server event can arrive out of order. When their
    // tolerance windows overlap, only a unique closest start owns the report.
    // Without a timestamp, multiple compatible cards are equally ambiguous.
    const gap = startedAt === undefined ? 0 : Math.abs(item.startedAt - startedAt)
    if (gap > 5_000 || gap > closestGap) continue
    match = gap === closestGap ? undefined : item
    closestGap = gap
  }
  if (!match) return undefined
  // A delayed TeamCreate result can span the next run before its card arrives.
  const verify = startedAt !== undefined && startedAt !== match.startedAt
  return { card: match, verifyAt: verify ? match.startedAt : undefined }
}

function useTeamCardCheck(sessionId: string | null, team: TeamDetail | undefined, at: number | undefined) {
  const teamName = team?.name
  const lookup = useMemo(() => (
    sessionId && teamName && at !== undefined ? { sessionId, teamName, at } : null
  ), [sessionId, teamName, at])
  const [result, setResult] = useState<{ lookup: typeof lookup; run?: string }>()

  useEffect(() => {
    if (!lookup) return
    let cancelled = false
    // Verify ownership only. Loading the old timeline into the session would replace the live run.
    void teamsApi.getWorkbenchForSession(lookup.sessionId, { teamName: lookup.teamName, at: lookup.at })
      .then(timeline => {
        const record = timeline.snapshots.at(-1)?.team
        const run = timeline.sessionId === lookup.sessionId && record?.name === lookup.teamName
          ? timeline.incarnationId ?? teamIdentityKey(record)
          : undefined
        if (!cancelled) setResult({ lookup, run })
      }, () => {
        if (!cancelled) setResult({ lookup })
      })
    return () => { cancelled = true }
  }, [lookup])

  if (!lookup || !team) return undefined
  if (result?.lookup !== lookup) return 'verifying'
  return result.run && result.run === teamIdentityKey(team) ? undefined : 'unconfirmed'
}

function isTurnResponseMessage(message: UIMessage) {
  return (
    message.type === 'assistant_text' ||
    message.type === 'tool_use' ||
    message.type === 'tool_result' ||
    (message.type === 'background_task' && !isAgentBackgroundTaskMessage(message)) ||
    message.type === 'error' ||
    message.type === 'task_summary'
  )
}

function turnUndoReady(
  session: PerSessionState | undefined,
  workspace: ReturnType<typeof getPhoneWorkspace>,
  workersBusy: boolean,
) {
  if (!session || workersBusy || !approvalConnectionReady(session) || session.isSwitchingProject ||
      session.isPreparingTurn || session.pendingStop || hasPendingPermissionRequests(session)) return false
  if (workspace ? !workspace.connected : isPhoneWorkspaceMode()) return false
  // A running CLI can be stopped for rewind only with its exact turn id.
  if (session.chatState !== 'idle') return !!session.stopTurnId
  return session.cliRunState !== 'running' && !session.stopTurnId && !session.streamingText.trim() &&
    !session.activeThinkingId && !session.activeToolUseId && !session.activeToolName
}

function supportsTranscriptBranch(session: PerSessionState | undefined) {
  if (!session || usesNativeAgent(session)) return false
  // Only a locally controlled desktop can inherit an Antigravity binding.
  const state = session.antigravity?.state
  return (state !== 'active' && state !== 'resume') || isDesktopRuntime()
}

function getBranchableMessageTargets(messages: UIMessage[]): Map<string, BranchableMessageTarget> {
  const branchableTargets = new Map<string, BranchableMessageTarget>()
  let currentTurnCandidates: Array<Extract<UIMessage, { type: 'user_text' | 'assistant_text' }>> = []
  let hasResponseForCurrentTurn = false

  const markCurrentTurnBranchable = () => {
    if (!hasResponseForCurrentTurn) return
    for (const candidate of currentTurnCandidates) {
      if (!candidate.transcriptMessageId) continue
      branchableTargets.set(candidate.id, {
        uiMessageId: candidate.id,
        transcriptMessageId: candidate.transcriptMessageId,
      })
    }
  }

  for (const message of messages) {
    if (message.type === 'user_text') {
      markCurrentTurnBranchable()
      currentTurnCandidates = []
      hasResponseForCurrentTurn = false
      if (!message.pending && message.transcriptMessageId) {
        currentTurnCandidates = [message]
      }
      continue
    }

    if (currentTurnCandidates.length === 0) continue

    if (isTurnResponseMessage(message)) {
      hasResponseForCurrentTurn = true
    }

    if (message.type === 'assistant_text' && message.transcriptMessageId) {
      currentTurnCandidates.push(message)
    }
  }

  markCurrentTurnBranchable()
  return branchableTargets
}

function collectTurnTargets(messages: UIMessage[]): Array<{ target: RewindTurnTarget; answered: boolean }> {
  let userMessageIndex = -1
  const turns: Array<{ target: RewindTurnTarget; answered: boolean }> = []
  let currentTarget: RewindTurnTarget | null = null
  let hasResponseForCurrentTarget = false

  for (const message of messages) {
    if (message.type === 'user_text' && !message.pending) {
      if (currentTarget) turns.push({ target: currentTarget, answered: hasResponseForCurrentTarget })
      userMessageIndex += 1
      currentTarget = {
        messageId: message.id,
        ...(message.transcriptMessageId ? { transcriptMessageId: message.transcriptMessageId } : {}),
        ...(message.awaitingReplay ? { awaitingReplay: true } : {}),
        userMessageIndex,
        content: message.content,
        expectedContent: message.modelContent ?? message.content,
        attachments: message.attachments,
        sessionReferences: message.sessionReferences,
      }
      hasResponseForCurrentTarget = false
      continue
    }

    if (currentTarget && isTurnResponseMessage(message)) {
      hasResponseForCurrentTarget = true
    }
  }

  if (currentTarget) turns.push({ target: currentTarget, answered: hasResponseForCurrentTarget })
  return turns
}

export function getCompletedTurnTargets(messages: UIMessage[]): RewindTurnTarget[] {
  return collectTurnTargets(messages).filter((turn) => turn.answered).map((turn) => turn.target)
}

/**
 * Prompts that never got a reply — a stop landed before the model answered.
 * The model has no output to protect there, so these stay editable even though
 * the server lists no checkpoint for a turn without a response.
 */
export function getUnansweredTurnTargets(
  messages: UIMessage[],
): Array<{ target: RewindTurnTarget; latest: boolean }> {
  const turns = collectTurnTargets(messages)
  return turns.flatMap((turn, index) =>
    turn.answered ? [] : [{ target: turn.target, latest: index === turns.length - 1 }])
}

export function getLatestCompletedTurnTarget(messages: UIMessage[]): RewindTurnTarget | null {
  const completedTurns = getCompletedTurnTargets(messages)
  return completedTurns.length > 0 ? completedTurns[completedTurns.length - 1] ?? null : null
}

function buildTurnCardInsertionMap(
  renderItems: RenderItem[],
  turnChangeCards: TurnChangeCardModel[],
) {
  const lastResponseIndexByTurnId = new Map<string, number>()
  const userIndexByTurnId = new Map<string, number>()
  let activeTurnId: string | null = null

  renderItems.forEach((item, index) => {
    if (item.kind === 'message' && item.message.type === 'user_text' && !item.message.pending) {
      activeTurnId = item.message.id
      userIndexByTurnId.set(activeTurnId, index)
      return
    }

    if (activeTurnId) {
      lastResponseIndexByTurnId.set(activeTurnId, index)
    }
  })

  const cardsByRenderIndex = new Map<number, TurnChangeCardModel[]>()
  turnChangeCards.forEach((card) => {
    // Tool usage alone does not establish a file change. Omit empty change
    // cards even when Bash coverage is unverified; conversation-only targets
    // keep their separate lightweight action.
    if (
      card.checkpoint.code.available &&
      card.checkpoint.code.filesChanged.length === 0
    ) return
    const renderIndex =
      lastResponseIndexByTurnId.get(card.target.messageId) ??
      userIndexByTurnId.get(card.target.messageId)
    if (renderIndex === undefined) return
    const existing = cardsByRenderIndex.get(renderIndex)
    if (existing) {
      existing.push(card)
    } else {
      cardsByRenderIndex.set(renderIndex, [card])
    }
  })

  return cardsByRenderIndex
}

type TurnFileEvidence = TurnOutputEvidence & { changedFiles: string[] }

const UNKNOWN_TURN_OUTPUT_EVIDENCE: TurnOutputEvidence = { unlistedWrites: true }

/**
 * Map each render item to what its turn's checkpoint knows: the REAL changed
 * files, so an assistant message can anchor its output chips on files that were
 * actually written this turn instead of guessing paths from the prose, and
 * whether anything else could have written one. Items are attributed to the
 * most recent preceding non-pending user message (the turn boundary).
 */
function buildChangedFilesByRenderIndex(
  renderItems: RenderItem[],
  turnChangeCards: TurnChangeCardModel[],
): Map<number, TurnFileEvidence> {
  const filesByTurnId = new Map<string, TurnFileEvidence>()
  for (const card of turnChangeCards) {
    const { code, unverifiedChangeSources, startedAt } = card.checkpoint
    filesByTurnId.set(card.target.messageId, {
      changedFiles: code.filesChanged,
      // An older server does not say; assume the worst.
      unlistedWrites: unverifiedChangeSources === undefined || unverifiedChangeSources.length > 0,
      ...(typeof startedAt === 'number' ? { startedAt } : {}),
    })
  }
  if (filesByTurnId.size === 0) return new Map()

  const filesByRenderIndex = new Map<number, TurnFileEvidence>()
  let activeTurnId: string | null = null
  renderItems.forEach((item, index) => {
    if (item.kind === 'message' && item.message.type === 'user_text' && !item.message.pending) {
      activeTurnId = item.message.id
      return
    }
    if (activeTurnId) {
      const files = filesByTurnId.get(activeTurnId)
      if (files) filesByRenderIndex.set(index, files)
    }
  })

  return filesByRenderIndex
}

/**
 * Pick one assistant message per checkpointed turn to own generated-artifact
 * fallback cards. Every assistant message still receives changedFiles for path
 * reconciliation; only the last visible reply may append files absent from its
 * prose, otherwise each progress update repeats the same turn-wide artifacts.
 */
function buildTurnOutputOwnerIndexes(
  renderItems: RenderItem[],
  turnChangeCards: TurnChangeCardModel[],
): Set<number> {
  const checkpointTurnIds = new Set(
    turnChangeCards.map((card) => card.target.messageId),
  )
  if (checkpointTurnIds.size === 0) return new Set()

  const lastAssistantIndexByTurnId = new Map<string, number>()
  let activeTurnId: string | null = null
  renderItems.forEach((item, index) => {
    if (item.kind === 'message' && item.message.type === 'user_text' && !item.message.pending) {
      activeTurnId = item.message.id
      return
    }
    if (
      activeTurnId &&
      checkpointTurnIds.has(activeTurnId) &&
      item.kind === 'message' &&
      item.message.type === 'assistant_text'
    ) {
      lastAssistantIndexByTurnId.set(activeTurnId, index)
    }
  })

  return new Set(lastAssistantIndexByTurnId.values())
}

/**
 * Where a render item sits inside its turn, which is what decides its spacing.
 *
 * `none` is the user bubble: it opens an exchange, so it carries the large gap
 * that separates one turn from the last. Everything else is a response and takes
 * the tight within-turn gap. The names still read positionally because the
 * boundaries are what the spacing is derived from — see `.chat-turn-rail*`,
 * which owns the actual values and deliberately draws nothing.
 */
export type TurnRailPosition = 'none' | 'start' | 'middle' | 'end' | 'solo'

/**
 * Rail position for every render item, indexed alongside `renderItems`.
 *
 * Deliberately breaks on EVERY `user_text`, unlike the turn-attribution walks above
 * (`buildTurnCardInsertionMap`, `buildChangedFilesByRenderIndex`,
 * `buildTurnOutputOwnerIndexes`, `getBranchableMessageTargets`) which skip
 * `pending` ones. Those answer "which turn owns this checkpoint", and a member
 * session's pending echo must not steal
 * ownership. This answers "where does the line stop", and a pending message still
 * renders as a visible right-aligned bubble (see the `user_text` case in
 * `MessageBlock`) — a bubble mid-column is a break whatever it means for
 * attribution. Do not "fix" this to match the others.
 */
export function buildTurnRailPositions(
  renderItems: RenderItem[],
  options: { hasTrailingStreamingItem?: boolean } = {},
): TurnRailPosition[] {
  const positions: TurnRailPosition[] = new Array<TurnRailPosition>(renderItems.length).fill('none')
  let runStart = -1

  /** Label the open run [runStart, endExclusive). `continues` = the streaming
   *  block will pick the line up below, so the run must not cap itself. */
  const closeRun = (endExclusive: number, continues: boolean) => {
    if (runStart < 0) return
    const last = endExclusive - 1
    for (let index = runStart; index <= last; index += 1) {
      positions[index] = index === runStart ? 'start' : 'middle'
    }
    if (!continues) positions[last] = runStart === last ? 'solo' : 'end'
    runStart = -1
  }

  renderItems.forEach((item, index) => {
    if (item.kind === 'message' && item.message.type === 'user_text') {
      closeRun(index, false)
      positions[index] = 'none'
      return
    }
    if (runStart < 0) runStart = index
  })

  closeRun(renderItems.length, Boolean(options.hasTrailingStreamingItem))

  return positions
}

/**
 * Rail position for the live streaming reply, which renders outside the virtual
 * list. It caps whatever run the transcript left open, or stands alone when the
 * user has just sent and nothing else has landed yet.
 */
export function trailingStreamingRailPosition(positions: TurnRailPosition[]): TurnRailPosition {
  const last = positions[positions.length - 1]
  return last === 'start' || last === 'middle' ? 'end' : 'solo'
}

function isCheckpointPreviewBudgetError(error: unknown): boolean {
  return error instanceof ApiError &&
    error.status === 413 &&
    typeof error.body === 'object' &&
    error.body !== null &&
    'error' in error.body &&
    error.body.error === 'HISTORY_CHECKPOINT_PREVIEW_LIMIT'
}

function isSessionTurnCheckpoint(value: unknown): value is SessionTurnCheckpoint {
  if (!value || typeof value !== 'object') return false
  const checkpoint = value as Partial<SessionTurnCheckpoint>
  return (
    Boolean(checkpoint.target) &&
    typeof checkpoint.target?.targetUserMessageId === 'string' &&
    typeof checkpoint.target?.userMessageIndex === 'number' &&
    Boolean(checkpoint.code) &&
    typeof checkpoint.code?.available === 'boolean' &&
    Array.isArray(checkpoint.code?.filesChanged) &&
    (checkpoint.restoreAvailable === undefined ||
      typeof checkpoint.restoreAvailable === 'boolean') &&
    (checkpoint.unverifiedChangeSources === undefined ||
      (Array.isArray(checkpoint.unverifiedChangeSources) &&
        checkpoint.unverifiedChangeSources.every((source) => typeof source === 'string')))
  )
}

function normalizeTurnCheckpoints(response: unknown): SessionTurnCheckpoint[] {
  if (!response || typeof response !== 'object') return []
  const checkpoints = (response as { checkpoints?: unknown }).checkpoints
  if (!Array.isArray(checkpoints)) return []
  return checkpoints.filter(isSessionTurnCheckpoint)
}

function memoryFileLabel(path: string) {
  const normalized = path.replace(/\\/g, '/')
  return normalized.split('/').pop() || normalized
}

function MemoryEventCard({ message }: { message: MemoryEvent }) {
  const t = useTranslation()
  const openMemorySettings = memorySettingsLink()
  const visibleFiles = message.files.slice(0, 3)
  const hiddenCount = Math.max(0, message.files.length - visibleFiles.length)

  return (
    <div className="mb-3 flex justify-center px-3">
      <div className="w-full max-w-2xl rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-3.5 py-3 text-xs">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]">
            <BookMarked size={15} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[13px] font-medium text-[var(--color-text-primary)]">
                {t('chat.memorySavedTitle', { count: message.files.length })}
              </div>
              {openMemorySettings && <Button
                variant="secondary"
                size="sm"
                onClick={() => openMemorySettings(message.files[0]?.path)}
                icon={<Settings size={13} aria-hidden="true" />}
              >
                {t('chat.memoryOpenSettings')}
              </Button>}
            </div>
            {message.message ? (
              <div className="mt-1 text-[var(--color-text-tertiary)]">{message.message}</div>
            ) : null}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {visibleFiles.map((file) => (
                <span
                  key={file.path}
                  title={file.path}
                  className="max-w-full truncate rounded-[var(--radius-xs)] bg-[var(--color-surface-container)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-text-secondary)]"
                >
                  {memoryFileLabel(file.path)}
                </span>
              ))}
              {hiddenCount > 0 ? (
                <span className="rounded-[var(--radius-xs)] bg-[var(--color-surface-container)] px-1.5 py-0.5 text-[11px] text-[var(--color-text-tertiary)]">
                  {t('chat.memoryMoreFiles', { count: hiddenCount })}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

type MessageListProps = {
  sessionId?: string | null
  compact?: boolean
  mobileLayout?: boolean
  /**
   * The host answers waiting requests from an approval bar in the composer's
   * place (the phone session page). Permission, plan and question cards then
   * shrink to a marker line here while they wait, so only one live copy exists.
   */
  decisionsInComposer?: boolean
  onOpenAgentRun?: (payload: OpenAgentRunPayload) => void
  /**
   * Lets a host that renders the list under a non-session id (an agent run's
   * own tab) tell an Agent card which session and tool ref its detail endpoint
   * lives behind. Defaults to the card's own ids.
   */
  resolveAgentActivityTarget?: ResolveAgentActivityTarget
}

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 48
const SCROLL_BOTTOM_SENTINEL = 1_000_000_000
const MAX_SCROLL_SNAPSHOTS = 100
const VIRTUALIZE_MIN_RENDER_ITEMS = 120
const VIRTUALIZE_MIN_CONTENT_CHARS = 120_000
// Touch-H5 disables content-visibility paint skipping for selection
// correctness (globals.css), which makes virtualization the only paint bound
// for long transcripts there — so it kicks in at half the desktop thresholds.
const TOUCH_H5_VIRTUALIZE_MIN_RENDER_ITEMS = 60
const TOUCH_H5_VIRTUALIZE_MIN_CONTENT_CHARS = 60_000
const VIRTUAL_OVERSCAN_PX = 1200
const VIRTUAL_DEFAULT_VIEWPORT_HEIGHT = 720
/** Floor for both estimated AND measured item heights, so it has to sit under
 *  the shortest real item — a collapsed activity line at ~34px. Set above that
 *  and every such row is recorded too tall forever: the clamp is applied to the
 *  ResizeObserver's reading too, so no amount of measuring corrects it. */
const VIRTUAL_MIN_ITEM_HEIGHT = 24
// Cap speculative layout only. A measured reply can span many viewports.
const VIRTUAL_MAX_ESTIMATED_HEIGHT = 24_000
// Chromium on Windows can report up to 2px ResizeObserver oscillations at
// fractional DPI. Keep the last accepted value as the baseline so cumulative
// real growth still crosses the band; only the back-and-forth noise is dropped.
const RESIZE_OBSERVER_JITTER_MAX_DELTA_PX = 2
// Native scroll anchoring and fractional DPI can leave the WebView a few CSS
// pixels shy of its computed bottom. Rewriting that correction on every live
// delta makes the two owners fight and turns the rounding into visible bounce.
const LIVE_FOLLOW_BOTTOM_GAP_TOLERANCE_PX = 4
const USER_SCROLL_INTENT_WINDOW_MS = 500
/**
 * Backstop for the disclosure suppression window. The window normally ends at
 * the next animation frame (see `handleDisclosureToggle`); this only bounds it
 * if that frame never runs, so a dropped rAF cannot leave follow off forever.
 */
const DISCLOSURE_FOLLOW_SUPPRESS_MS = 400
/** Collapse toggles inside the transcript, matched via event delegation. */
const CHAT_DISCLOSURE_SELECTOR = '[data-chat-disclosure="true"]'
const CONVERSATION_NAVIGATION_MIN_ITEMS = 4
const CONVERSATION_NAVIGATION_FULL_MIN_WIDTH_PX = 960
const CONVERSATION_NAVIGATION_COMPACT_MIN_WIDTH_PX = 560
const STREAMING_ASSISTANT_NAVIGATION_KEY = 'streaming-assistant-message'
const EMPTY_MESSAGES: UIMessage[] = []
const EMPTY_AGENT_TASK_NOTIFICATIONS: Record<string, AgentTaskNotification> = {}
const CHAT_SCROLL_AREA_CLASS = [
  'chat-scroll-area',
  '[scrollbar-width:auto]',
  '[scrollbar-color:color-mix(in_srgb,var(--color-outline)_72%,transparent)_transparent]',
  '[&::-webkit-scrollbar]:w-2.5',
  '[&::-webkit-scrollbar-track]:bg-transparent',
  '[&::-webkit-scrollbar-thumb]:rounded-full',
  '[&::-webkit-scrollbar-thumb]:border-[3px]',
  '[&::-webkit-scrollbar-thumb]:border-transparent',
  '[&::-webkit-scrollbar-thumb]:bg-[color-mix(in_srgb,var(--color-outline)_74%,transparent)]',
  '[&::-webkit-scrollbar-thumb]:bg-clip-content',
  '[&::-webkit-scrollbar-thumb:hover]:border-2',
  '[&::-webkit-scrollbar-thumb:hover]:bg-[color-mix(in_srgb,var(--color-outline)_90%,transparent)]',
].join(' ')
const CHAT_RENDER_ITEM_CLASS = [
  'chat-render-item',
].join(' ')

/**
 * Carries the turn rail. Kept separate from `chat-render-item` on purpose: the
 * streaming reply and the turn status line also sit on the rail but are not
 * transcript items, and `.chat-render-item` is counted exactly in tests.
 */
const CHAT_TURN_RAIL_CLASS = 'chat-turn-rail'

function turnRailClass(position: TurnRailPosition): string {
  return `${CHAT_TURN_RAIL_CLASS} chat-turn-rail--${position}`
}

export function isRenderItemFullyVisibleInChatScroller(renderItem: HTMLElement) {
  const scroller = renderItem.closest<HTMLElement>('.chat-scroll-area')
  if (!scroller) return false

  const itemRect = renderItem.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  return itemRect.top >= scrollerRect.top &&
    itemRect.bottom <= scrollerRect.bottom &&
    itemRect.left >= scrollerRect.left &&
    itemRect.right <= scrollerRect.right
}

type SessionScrollAnchor = {
  itemKey: string
  // CSS pixels relative to the scroller, including a partially clipped row.
  offset: number
}

type SessionScrollSnapshot = {
  scrollTop: number
  wasAtBottom: boolean
  anchor?: SessionScrollAnchor
}

// A row can be many screens tall. Keep a caret at the reading line locally
// while it is mounted. Session snapshots only ever hold row ids and pixels.
function captureReadingPoint(container: HTMLElement) {
  const rect = container.getBoundingClientRect()
  const x = rect.left + rect.width / 2
  const y = rect.top + container.clientHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO
  const doc = container.ownerDocument
  let range = doc.caretRangeFromPoint?.(x, y)
  if (!range) {
    const caret = doc.caretPositionFromPoint?.(x, y)
    if (!caret) return null
    range = doc.createRange()
    range.setStart(caret.offsetNode, caret.offset)
    range.collapse(true)
  }
  const node = range.startContainer
  if (node.nodeType !== Node.TEXT_NODE || !container.contains(node) ||
    !node.parentElement?.closest('.chat-reading-markdown')) return null
  const line = range.getBoundingClientRect()
  const offset = line.top - rect.top
  if (line.height <= 0 || offset < 0 || offset >= container.clientHeight) return null
  return { range, offset }
}

type ScrollSnapshotBoundaryProps = {
  sessionId: string | null | undefined
  onLeave: () => void
  children: ReactNode
}

// Read the outgoing DOM before React replaces it. A scroll event snapshot can
// be stale after async layout; hook cleanups on updates run after DOM mutations.
class ScrollSnapshotBoundary extends Component<ScrollSnapshotBoundaryProps> {
  getSnapshotBeforeUpdate(previous: ScrollSnapshotBoundaryProps) {
    if (previous.sessionId !== this.props.sessionId) previous.onLeave()
    return null
  }

  componentDidUpdate() {
    // React requires this lifecycle when getSnapshotBeforeUpdate is used.
  }

  componentWillUnmount() {
    this.props.onLeave()
  }

  render() {
    return this.props.children
  }
}

type VirtualViewport = {
  scrollTop: number
  viewportHeight: number
}

type VirtualTranscriptItem = {
  item: RenderItem
  index: number
}

type VirtualTranscriptWindow = {
  enabled: boolean
  beforeHeight: number
  afterHeight: number
  items: VirtualTranscriptItem[]
  offsets: number[]
  totalHeight: number
}

type ConversationFindMatch = {
  renderIndex: number
  renderItemKey: string
  occurrenceIndex: number
  query: string
}

const MAX_CONVERSATION_FIND_MATCHES = 1_000
const CONVERSATION_FIND_CONTENT_REFRESH_MS = 80

const sessionScrollSnapshots = new Map<string, SessionScrollSnapshot>()

export function resetSessionScrollSnapshotsForTests() {
  sessionScrollSnapshots.clear()
}

function isNearScrollBottom(element: HTMLElement) {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <=
    AUTO_SCROLL_BOTTOM_THRESHOLD_PX
  )
}

function rememberSessionScroll(sessionId: string, element: HTMLElement, wasAtBottom = isNearScrollBottom(element)) {
  if (sessionScrollSnapshots.size >= MAX_SCROLL_SNAPSHOTS && !sessionScrollSnapshots.has(sessionId)) {
    const oldestSessionId = sessionScrollSnapshots.keys().next().value
    if (oldestSessionId) {
      sessionScrollSnapshots.delete(oldestSessionId)
    }
  }

  const containerTop = element.getBoundingClientRect().top
  const firstVisibleRow = !wasAtBottom && [...element.querySelectorAll<HTMLElement>('[data-chat-render-item-key]')]
    .find((row) => {
      const rect = row.getBoundingClientRect()
      return rect.height > 0 && rect.bottom > containerTop && rect.top < containerTop + element.clientHeight
    })
  sessionScrollSnapshots.set(sessionId, {
    scrollTop: element.scrollTop,
    wasAtBottom,
    anchor: firstVisibleRow ? {
      itemKey: firstVisibleRow.dataset.chatRenderItemKey!,
      offset: firstVisibleRow.getBoundingClientRect().top - containerTop,
    } : undefined,
  })
}

function getBottomScrollTop(element: HTMLElement) {
  return Math.max(0, element.scrollHeight - element.clientHeight)
}

function setScrollTopWithoutLayoutRead(element: HTMLElement, scrollTop: number) {
  element.scrollTop = Math.max(0, scrollTop)
}

function setScrollToBottomWithoutLayoutRead(element: HTMLElement) {
  element.scrollTop = SCROLL_BOTTOM_SENTINEL

  // Browsers clamp the large value to the true bottom without needing us to
  // synchronously read layout metrics. JSDOM test doubles do not clamp, so keep
  // the old numeric behavior there as a fallback.
  if (element.scrollTop === SCROLL_BOTTOM_SENTINEL) {
    element.scrollTop = getBottomScrollTop(element)
  }
}

function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function getRenderItemKey(item: RenderItem) {
  if (item.kind === 'tool_group' || item.kind === 'team_card') return item.id
  return item.message.id
}

// Both replayed and synthetic rows can keep their key when the decision changes.
function matchesNavigationPermission(session: PerSessionState | undefined, permission: ChatNavigationTarget['permission']) {
  if (!permission) return true
  const pending = getPendingPermission(session, permission.requestId)
  return !!pending && !pending.sourceConflict && pending.requestInstanceId === permission.requestInstanceId
}

function findConversationMatches(
  renderItems: RenderItem[],
  streamingText: string,
  query: string,
): ConversationFindMatch[] {
  const needle = query.toLocaleLowerCase()
  if (!needle) return []
  const matches: ConversationFindMatch[] = []

  renderItems.forEach((item, renderIndex) => {
    if (matches.length >= MAX_CONVERSATION_FIND_MATCHES || item.kind !== 'message') return
    const message = item.message
    if (message.type !== 'user_text' && message.type !== 'assistant_text') return
    let occurrenceIndex = 0
    const text = message.content.toLocaleLowerCase()
    let offset = text.indexOf(needle)
    while (offset !== -1 && matches.length < MAX_CONVERSATION_FIND_MATCHES) {
      matches.push({
        renderIndex,
        renderItemKey: getRenderItemKey(item),
        occurrenceIndex,
        query,
      })
      occurrenceIndex += 1
      offset = text.indexOf(needle, offset + needle.length)
    }
  })

  if (matches.length < MAX_CONVERSATION_FIND_MATCHES && streamingText.trim()) {
    const text = streamingText.toLocaleLowerCase()
    let occurrenceIndex = 0
    let offset = text.indexOf(needle)
    while (offset !== -1 && matches.length < MAX_CONVERSATION_FIND_MATCHES) {
      matches.push({
        renderIndex: renderItems.length,
        renderItemKey: STREAMING_ASSISTANT_NAVIGATION_KEY,
        occurrenceIndex,
        query,
      })
      occurrenceIndex += 1
      offset = text.indexOf(needle, offset + needle.length)
    }
  }

  return matches
}

function collectConversationFindRanges(root: Node, query: string) {
  const ranges: Range[] = []
  const needle = query.toLocaleLowerCase()
  if (!needle) return ranges
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT
      if (node.parentElement?.closest('[data-find-bar], script, style, noscript')) {
        return NodeFilter.FILTER_REJECT
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })

  let textNode = walker.nextNode() as Text | null
  while (textNode) {
    const text = textNode.nodeValue?.toLocaleLowerCase() ?? ''
    let offset = text.indexOf(needle)
    while (offset !== -1 && ranges.length < MAX_CONVERSATION_FIND_MATCHES) {
      const range = document.createRange()
      range.setStart(textNode, offset)
      range.setEnd(textNode, offset + needle.length)
      ranges.push(range)
      offset = text.indexOf(needle, offset + needle.length)
    }
    if (ranges.length >= MAX_CONVERSATION_FIND_MATCHES) break
    textNode = walker.nextNode() as Text | null
  }
  return ranges
}

function clearConversationFindHighlights() {
  const highlights = (globalThis.CSS as any)?.highlights as Map<string, unknown> | undefined
  highlights?.delete('cc-find-results')
  highlights?.delete('cc-find-active')
}

function paintConversationFindHighlights(root: HTMLElement, match: ConversationFindMatch) {
  const highlights = (globalThis.CSS as any)?.highlights as Map<string, unknown> | undefined
  const HighlightCtor = (globalThis as any).Highlight
  if (!highlights || !HighlightCtor) return

  const resultRanges = collectConversationFindRanges(root, match.query)
  const target = Array.from(root.querySelectorAll<HTMLElement>('[data-chat-render-item-key]'))
    .find((node) => node.dataset.chatRenderItemKey === match.renderItemKey)
  const targetRanges = target
    ? resultRanges.filter((range) => target.contains(range.startContainer))
    : []
  const activeRange = targetRanges[Math.min(match.occurrenceIndex, Math.max(0, targetRanges.length - 1))]

  const results = new HighlightCtor()
  for (const range of resultRanges) results.add(range)
  highlights.set('cc-find-results', results)

  if (activeRange) {
    const active = new HighlightCtor()
    active.add(activeRange)
    active.priority = 1
    highlights.set('cc-find-active', active)
  } else {
    highlights.delete('cc-find-active')
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getShallowStringWeight(value: unknown, depth = 0): number {
  if (typeof value === 'string') return value.length
  if (!value || depth > 1) return 0
  if (Array.isArray(value)) {
    return value.slice(0, 12).reduce((total, item) => total + getShallowStringWeight(item, depth + 1), 0)
  }
  if (!isRecordValue(value)) return 0

  let total = 0
  for (const item of Object.values(value).slice(0, 24)) {
    total += getShallowStringWeight(item, depth + 1)
    if (total >= VIRTUALIZE_MIN_CONTENT_CHARS) return total
  }
  return total
}

function getMessageContentWeight(message: UIMessage): number {
  switch (message.type) {
    case 'user_text':
    case 'assistant_text':
    case 'thinking':
    case 'system':
      return message.content.length
    case 'tool_use':
      return getShallowStringWeight(message.input) + (message.partialInput?.length ?? 0)
    case 'tool_result':
      return getShallowStringWeight(message.content)
    case 'permission_request':
      return getShallowStringWeight(message.input) + (message.description?.length ?? 0)
    case 'error':
      return message.message.length
    case 'compact_summary':
      return message.title.length + (message.summary?.length ?? 0)
    case 'goal_event':
      return (message.objective?.length ?? 0) + (message.message?.length ?? 0)
    case 'memory_event':
      return (message.message?.length ?? 0) + message.files.reduce((total, file) => total + file.path.length + (file.summary?.length ?? 0), 0)
    case 'background_task':
      return getShallowStringWeight(message.task)
    case 'task_summary':
      return message.tasks.reduce((total, task) => total + task.subject.length + (task.activeForm?.length ?? 0), 0)
  }
}

function getRenderItemContentWeight(item: RenderItem): number {
  if (item.kind === 'message') return getMessageContentWeight(item.message)
  // The team card is a fixed-height summary, so it contributes no text weight
  // to the virtualization heuristic.
  if (item.kind === 'team_card') return 0
  return item.steps.reduce(
    (total, step) => total + getMessageContentWeight(step.kind === 'tool' ? step.toolCall : step.message),
    0,
  )
}

export function shouldVirtualizeRenderItems(
  metrics: VirtualRenderItemMetric[],
  touchH5 = isTouchH5Document(),
) {
  const minRenderItems = touchH5 ? TOUCH_H5_VIRTUALIZE_MIN_RENDER_ITEMS : VIRTUALIZE_MIN_RENDER_ITEMS
  const minContentChars = touchH5 ? TOUCH_H5_VIRTUALIZE_MIN_CONTENT_CHARS : VIRTUALIZE_MIN_CONTENT_CHARS
  if (metrics.length >= minRenderItems) return true

  let totalWeight = 0
  for (const metric of metrics) {
    totalWeight += metric.contentWeight
    if (totalWeight >= minContentChars) return true
  }
  return false
}

function countLineBreaksCapped(content: string, maxLines: number) {
  let lineBreaks = 0
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      lineBreaks += 1
      if (lineBreaks >= maxLines) return lineBreaks
    }
  }
  return lineBreaks
}

function estimateTextHeight(content: string, baseHeight: number) {
  const sample = content.length > 12_000 ? content.slice(0, 12_000) : content
  const sampledLineBreaks = countLineBreaksCapped(sample, 900)
  const explicitLines = content.length > sample.length
    ? Math.ceil((sampledLineBreaks + 1) * (content.length / sample.length))
    : sampledLineBreaks + 1
  const wrappedLines = Math.ceil(content.length / 76)
  const estimated = baseHeight + Math.max(explicitLines, wrappedLines) * 22
  return clampNumber(estimated, VIRTUAL_MIN_ITEM_HEIGHT, VIRTUAL_MAX_ESTIMATED_HEIGHT)
}

/* Base heights are the non-text chrome of one item, measured as a border box so
 * they match what the ResizeObserver reports. Post-rail that is:
 *   prompt   24 rail padding-top (the turn gap) + 8 padding-bottom
 *            + 26 bubble padding + 36 action bar = 94
 *   reply    8 rail padding-bottom + 36 action bar = 44 (the card is gone)
 * The action bar is 36 (mt-2 + h-7) and always reserves its space — it must not
 * collapse on hover, or the transcript shifts under the reader's cursor. */
function estimateMessageHeight(message: UIMessage): number {
  switch (message.type) {
    case 'user_text': {
      const baseHeight = message.attachments?.length ? 160 : 94
      return estimateTextHeight(message.content, baseHeight + (message.expertise ? 20 : 0))
    }
    case 'assistant_text':
      return estimateTextHeight(message.content, 44)
    case 'thinking':
      return estimateTextHeight(message.content, 40)
    case 'tool_use':
      return clampNumber(92 + Math.ceil(getMessageContentWeight(message) / 120) * 18, 72, 2200)
    case 'tool_result':
      return clampNumber(88 + Math.ceil(getMessageContentWeight(message) / 120) * 18, 64, 2200)
    case 'background_task':
    case 'goal_event':
    case 'memory_event':
    case 'permission_request':
    case 'task_summary':
      return 110
    case 'compact_summary':
      return message.summary ? clampNumber(92 + Math.ceil(message.summary.length / 90) * 20, 80, 1800) : 70
    case 'error':
    case 'system':
      return 64
  }
}

/** A collapsed activity group is one header line, however many steps it holds:
 *  py-1 (8) + a 12.5px line (~18) + the turn's padding-bottom (8).
 *
 *  A group only renders its rows while it is still running, and a running group
 *  sits at the scroll anchor where items are mounted and measured — so estimates
 *  are only ever consulted for the settled, collapsed form, which is this line. */
const ACTIVITY_GROUP_COLLAPSED_HEIGHT = 34
/** Avatar row plus two text lines, plus the turn's padding-bottom. */
const TEAM_CARD_HEIGHT = 86
/** Collapsed coordination disclosure below the card adds one compact row. */
const TEAM_CARD_WITH_AUDIT_HEIGHT = 116

export function estimateRenderItemHeight(item: RenderItem): number {
  if (item.kind === 'message') return estimateMessageHeight(item.message)
  if (item.kind === 'team_card') {
    return item.coordinationToolCalls.length > 0
      ? TEAM_CARD_WITH_AUDIT_HEIGHT
      : TEAM_CARD_HEIGHT
  }
  // Agent dispatch groups keep their taller per-agent cards; everything else
  // collapses to the single-line activity header.
  const isAgentGroup = item.toolCalls.length > 0 && item.toolCalls.every((toolCall) => toolCall.toolName === 'Agent')
  if (!isAgentGroup) return ACTIVITY_GROUP_COLLAPSED_HEIGHT
  const textWeight = getRenderItemContentWeight(item)
  return clampNumber(92 + item.toolCalls.length * 78 + Math.ceil(textWeight / 140) * 16, 88, 2600)
}

function getMessageMetricSignature(message: UIMessage): string {
  switch (message.type) {
    case 'user_text':
      return `${message.type}:${message.content.length}:${message.attachments?.length ?? 0}:${message.pending ? 1 : 0}:${message.expertise ? 1 : 0}`
    case 'assistant_text':
    case 'thinking':
    case 'system':
      return `${message.type}:${message.content.length}`
    case 'tool_use':
      return `${message.type}:${message.toolName}:${message.toolUseId}:${message.partialInput?.length ?? 0}:${message.isPending ? 1 : 0}:${message.status ?? ''}`
    case 'tool_result':
      return `${message.type}:${message.toolUseId}:${message.isError ? 1 : 0}`
    case 'compact_summary':
      return `${message.type}:${message.phase ?? ''}:${message.title.length}:${message.summary?.length ?? 0}`
    case 'goal_event':
      return `${message.type}:${message.action}:${message.status ?? ''}:${message.objective?.length ?? 0}:${message.message?.length ?? 0}`
    case 'memory_event':
      return `${message.type}:${message.event}:${message.files.length}:${message.message?.length ?? 0}`
    case 'background_task':
      return `${message.type}:${message.task.taskId}:${message.task.status}:${message.task.updatedAt}`
    case 'permission_request':
      return `${message.type}:${message.requestId}:${message.toolUseId ?? ''}:${message.description?.length ?? 0}`
    case 'error':
      return `${message.type}:${message.code}:${message.message.length}`
    case 'task_summary':
      return `${message.type}:${message.tasks.length}:${message.tasks.map((task) => task.id).join(',')}`
  }
}

/**
 * Move measured heights from rows that disappeared to rows that appeared with
 * the same reload signature, in order. Rows that kept their key are untouched.
 *
 * A transcript reload after a reply, or a checkpoint refresh, can hand the same
 * messages back under new ids. Heights are keyed by id, so those rows would
 * fall back to estimates, and in a tool-heavy session the estimates run far
 * above the collapsed rows that were measured: the same scrollTop then lands
 * many turns above the tail (#1652, #1662).
 */
export function carryMeasuredHeightsToRenamedItems(
  heights: Map<string, number>,
  previousKeys: string[],
  previousSignatures: string[],
  nextKeys: string[],
  nextSignatures: string[],
): number {
  if (previousKeys.length === 0 || previousKeys === nextKeys) return 0
  const nextKeySet = new Set(nextKeys)
  const orphanedHeightsBySignature = new Map<string, number[]>()
  previousKeys.forEach((key, index) => {
    if (nextKeySet.has(key)) return
    const height = heights.get(key)
    const signature = previousSignatures[index]
    if (height === undefined || signature === undefined) return
    const queue = orphanedHeightsBySignature.get(signature)
    if (queue) queue.push(height)
    else orphanedHeightsBySignature.set(signature, [height])
  })
  if (orphanedHeightsBySignature.size === 0) return 0

  const previousKeySet = new Set(previousKeys)
  let carried = 0
  nextKeys.forEach((key, index) => {
    if (previousKeySet.has(key) || heights.has(key)) return
    const height = orphanedHeightsBySignature.get(nextSignatures[index] ?? '')?.shift()
    if (height === undefined) return
    heights.set(key, height)
    carried += 1
  })
  return carried
}

function messageDisclosureKey(sessionId: string | null | undefined, message: UIMessage) {
  if (message.type === 'thinking') return disclosureKeyFor(sessionId, message.type, message.id)
  if (message.type === 'tool_use' || message.type === 'tool_result') {
    return disclosureKeyFor(sessionId, message.type, message.id, message.toolUseId)
  }
}

// Metric signatures summarize lengths for cheap estimates, not row identity:
// equal-length Markdown can have different geometry. Include disclosure state
// because renamed thinking/result rows may remount collapsed after being open.
function getRenderItemReloadSignature(item: RenderItem, sessionId: string | null | undefined): string {
  if (item.kind !== 'message') return JSON.stringify(item)
  const message = item.message
  const expanded = getDisclosure(messageDisclosureKey(sessionId, message)) ?? false
  return JSON.stringify([{ ...message, id: undefined, timestamp: undefined }, expanded])
}

function haveSameRenderItemKeys(previous: string[], next: string[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

function getRenderItemMetricSignature(item: RenderItem): string {
  if (item.kind === 'message') return getMessageMetricSignature(item.message)
  if (item.kind === 'team_card') {
    return `team_card:${item.id}:${item.coordinationToolCalls.length}`
  }
  return item.steps
    .map((step) => getMessageMetricSignature(step.kind === 'tool' ? step.toolCall : step.message))
    .join('|')
}

function findVirtualStartIndex(offsets: number[], target: number) {
  let low = 0
  let high = offsets.length - 1
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if ((offsets[mid + 1] ?? offsets[mid] ?? 0) < target) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return Math.max(0, low)
}

function findVirtualEndIndex(offsets: number[], target: number) {
  let low = 0
  let high = offsets.length - 1
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if ((offsets[mid] ?? 0) <= target) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return clampNumber(low + 1, 0, offsets.length - 1)
}

export function buildVirtualItemOffsets(
  itemKeys: string[],
  metrics: VirtualRenderItemMetric[],
  measuredHeights: Map<string, number>,
) {
  const offsets = new Array<number>(itemKeys.length + 1)
  offsets[0] = 0
  for (let index = 0; index < itemKeys.length; index += 1) {
    const measuredHeight = measuredHeights.get(itemKeys[index]!)
    const height = measuredHeight && measuredHeight > 0
      ? measuredHeight
      : metrics[index]?.estimatedHeight ?? VIRTUAL_MIN_ITEM_HEIGHT
    offsets[index + 1] = offsets[index]! + height
  }
  return offsets
}

const CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO = 0.25

export function getActiveConversationNavigationItemId(
  items: ConversationNavigationItem[],
  offsets: number[],
  scrollTop: number,
  viewportHeight: number,
) {
  if (items.length === 0) return null
  if (scrollTop <= 1) return items[0]!.id
  const readingAnchor = scrollTop + viewportHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO
  let activeItem = items[0]!

  for (const item of items) {
    if ((offsets[item.renderIndex] ?? 0) > readingAnchor) break
    activeItem = item
  }

  return activeItem.id
}

export function getConversationNavigationTargetScrollTop(
  item: ConversationNavigationItem,
  offsets: number[],
  viewportHeight: number,
  totalHeight: number,
) {
  const targetTop = offsets[item.renderIndex] ?? 0
  const readingAnchor = viewportHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO
  return clampNumber(targetTop - readingAnchor, 0, Math.max(0, totalHeight - viewportHeight))
}

function buildVirtualTranscriptWindow(
  renderItems: RenderItem[],
  itemKeys: string[],
  metrics: VirtualRenderItemMetric[],
  measuredHeights: Map<string, number>,
  viewport: VirtualViewport,
  virtualized: boolean,
  anchor?: SessionScrollAnchor | null,
): VirtualTranscriptWindow {
  const offsets = buildVirtualItemOffsets(itemKeys, metrics, measuredHeights)
  const totalHeight = offsets[renderItems.length] ?? 0
  if (!virtualized) {
    return {
      enabled: false,
      beforeHeight: 0,
      afterHeight: 0,
      items: renderItems.map((item, index) => ({ item, index })),
      offsets,
      totalHeight,
    }
  }

  const viewportHeight = viewport.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight)
  const anchorIndex = anchor ? itemKeys.indexOf(anchor.itemKey) : -1
  // Keep the saved row mounted even if its async content is temporarily shorter
  // than the saved intra-row offset. DOM alignment below owns the final pixels.
  const anchorTop = anchorIndex >= 0
    ? offsets[anchorIndex]! + Math.min(-anchor!.offset, offsets[anchorIndex + 1]! - offsets[anchorIndex]! - 1)
    : viewport.scrollTop
  const scrollTop = clampNumber(anchorTop, 0, maxScrollTop)
  const windowTop = Math.max(0, scrollTop - VIRTUAL_OVERSCAN_PX)
  const windowBottom = Math.min(totalHeight, scrollTop + viewportHeight + VIRTUAL_OVERSCAN_PX)
  const startIndex = findVirtualStartIndex(offsets, windowTop)
  const endIndex = Math.min(renderItems.length, findVirtualEndIndex(offsets, windowBottom))

  return {
    enabled: true,
    beforeHeight: offsets[startIndex] ?? 0,
    afterHeight: totalHeight - (offsets[endIndex] ?? totalHeight),
    items: renderItems.slice(startIndex, endIndex).map((item, offset) => ({
      item,
      index: startIndex + offset,
    })),
    offsets,
    totalHeight,
  }
}

const VIRTUAL_SPACER_CHUNK_PX = 800

function VirtualSpacer({ height, position }: { height: number; position: 'top' | 'bottom' }) {
  if (height <= 0) return null
  if (height <= VIRTUAL_SPACER_CHUNK_PX) {
    return (
      <div
        data-virtual-spacer={position}
        aria-hidden="true"
        style={{ height }}
      />
    )
  }

  // Splitting the spacer into chunks lets the WebView keep painting placeholder
  // boxes via content-visibility:auto + contain-intrinsic-size, instead of
  // leaving a single huge area unpainted while React reconciles the window.
  const chunkCount = Math.max(1, Math.ceil(height / VIRTUAL_SPACER_CHUNK_PX))
  const chunkHeight = Math.floor(height / chunkCount)
  const remainder = height - chunkHeight * chunkCount
  const chunks: Array<{ key: string; px: number }> = []
  for (let i = 0; i < chunkCount; i++) {
    const px = i === chunkCount - 1 ? chunkHeight + remainder : chunkHeight
    chunks.push({ key: `${position}-${i}`, px })
  }

  return (
    <div
      data-virtual-spacer={position}
      aria-hidden="true"
      className="overflow-hidden"
      // Fractional zoom rounds each chunk independently. Keep their accumulated
      // error out of scrollHeight so native scrolling cannot toggle the window.
      style={{ height }}
    >
      {chunks.map((chunk) => (
        <div
          key={chunk.key}
          data-virtual-spacer-chunk={position}
          style={{
            height: chunk.px,
            contentVisibility: 'auto',
            containIntrinsicSize: `0 ${chunk.px}px`,
          }}
        />
      ))}
    </div>
  )
}

// Keep one row component across the virtualization threshold. Replacing its
// subtree would close nested tools and discard the focused control.
const TranscriptRow = memo(function TranscriptRow({
  itemKey,
  onHeightChange,
  paintContained,
  highlighted,
  railPosition,
  children,
}: {
  itemKey: string
  onHeightChange?: (itemKey: string, height: number, initial?: boolean) => void
  paintContained: boolean
  highlighted: boolean
  railPosition: TurnRailPosition
  children: ReactNode
}) {
  const itemRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const node = itemRef.current
    if (!node || !onHeightChange) return undefined

    const initialHeight = node.getBoundingClientRect().height
    if (Number.isFinite(initialHeight) && initialHeight > 0) onHeightChange(itemKey, initialHeight, true)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      // Border box, not `contentRect`: the rail's padding is the gap between
      // turns, so a content-box read would under-measure every item by that gap
      // and the virtualizer's offsets would drift low over a long transcript.
      // `borderBoxSize` predates every browser we ship on; the fallback is for
      // environments that stub ResizeObserver with `contentRect` alone.
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      if (Number.isFinite(height) && height > 0) {
        // Keep the layout engine's fractional CSS-pixel measurement. Rounding
        // each sample upward creates a discontinuity at every integer boundary:
        // at fractional Windows DPI a stable row reported as 117.99/118.01px
        // then becomes 118/119px, bypasses the sub-pixel guard below, and makes
        // the virtual window repaint forever (#1223).
        onHeightChange(itemKey, height)
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [itemKey, onHeightChange])

  return (
    <div
      ref={itemRef}
      data-virtual-message-item={onHeightChange ? itemKey : undefined}
      data-chat-render-item-key={itemKey}
      data-turn-rail={railPosition}
      className={`${CHAT_RENDER_ITEM_CLASS} ${paintContained ? 'chat-render-item--cv ' : ''}${turnRailClass(railPosition)} ${highlighted ? 'chat-render-item--navigation-target' : ''}`}
    >
      {children}
    </div>
  )
})

export function MessageList({
  sessionId,
  compact = false,
  mobileLayout = false,
  decisionsInComposer = false,
  onOpenAgentRun,
  resolveAgentActivityTarget,
}: MessageListProps = {}) {
  const activeTabId = useTabStore((s) => s.activeTabId)
  const resolvedSessionId = sessionId ?? activeTabId
  const isWorkspacePanelOpen = useWorkspaceStore((state) =>
    resolvedSessionId ? (state.bySession[resolvedSessionId]?.layout ?? 'hidden') !== 'hidden' : false,
  )
  const workspacePanelOrigin = useWorkspaceStore((state) =>
    resolvedSessionId ? state.bySession[resolvedSessionId]?.origin ?? null : null,
  )
  const sessionState = useChatStore((s) =>
    resolvedSessionId ? s.sessions[resolvedSessionId] : undefined,
  )
  const branchSession = useSessionStore((s) => s.branchSession)
  const loadOlderHistory = useChatStore((s) => s.loadOlderHistory)
  const memberSessionTeam = useTeamStore((s) => (
    resolvedSessionId ? s.getTeamByMemberSessionId(resolvedSessionId) : null
  ))
  const isMemberSession = Boolean(memberSessionTeam)
  const isAgentRunTab = useTabStore((s) => s.tabs.some((tab) => (
    tab.sessionId === resolvedSessionId &&
    (tab.type === 'subagent' || tab.type === 'team-member')
  )))
  const isDirectAgentSession = isMemberSession || isAgentRunTab
  const isSideChatSession = useSideChatStore((s) => Boolean(resolvedSessionId && s.entries[resolvedSessionId]))
  const teamWorkbench = useTeamStore((s) =>
    resolvedSessionId ? s.workbenchesBySession[resolvedSessionId] : undefined,
  )
  const activeTeamName = useTeamStore((s) => (
    resolvedSessionId ? s.teamNameBySession[resolvedSessionId] : undefined
  ))
  const activeTeamStartedAt = useTeamStore((s) => (
    resolvedSessionId ? s.activeTeamStartedAtBySession[resolvedSessionId] : undefined
  ))
  const interruptedTeamName = useTeamPlanStore(interruptedTeamNameOf(resolvedSessionId))
  const teamSnapshot = useMemo(() => {
    const snapshots = teamWorkbench?.snapshots
    return snapshots?.length
      ? snapshotWithHistoricalMembers(snapshots, snapshots.length - 1)
      : undefined
  }, [teamWorkbench?.snapshots])
  const teamTaskWindows = useMemo(
    () => teamTaskWindowsForSnapshot(teamSnapshot, activeTeamStartedAt),
    [activeTeamStartedAt, teamSnapshot],
  )
  const openTeamWorkbench = useCallback((leadSessionId: string, team: TeamDetail) => {
    const latest = useTeamStore.getState().workbenchesBySession[leadSessionId]?.snapshots.at(-1)?.team
    if (!latest || latest.name !== team.name || teamIdentityKey(latest) !== teamIdentityKey(team)) return
    useTabStore.getState().openTeamWorkbenchTab(leadSessionId, team.name)
  }, [])
  const teamMemberNames = useMemo(() => {
    if (!teamSnapshot) return undefined
    return new Set(teamSnapshot.team.members.flatMap((member) =>
      member.name ? [member.name] : [],
    ))
  }, [teamSnapshot])
  const addToast = useUIStore((s) => s.addToast)
  const messages = sessionState?.messages ?? EMPTY_MESSAGES
  const rewindRetry = sessionState?.rewindHistoryRetry
  const checkpointHistoryReady = !rewindRetry && sessionState?.historyStatus === 'ready' && sessionState?.historyHydrated === true
  const chatState = sessionState?.chatState ?? 'idle'
  const isPreparingTurn = Boolean(sessionState?.isPreparingTurn)
  const historyMutationEpoch = sessionState?.historyMutationEpoch ?? 0
  const streamingText = sessionState?.streamingText ?? ''
  const streamingToolInput = sessionState?.streamingToolInput ?? ''
  const activeThinkingId = sessionState?.activeThinkingId ?? null
  const hasApiRetry = Boolean(sessionState?.apiRetry)
  const hasStreamingFallback = Boolean(sessionState?.streamingFallback)
  const backgroundAgentTasks = sessionState?.backgroundAgentTasks
  const hasRunningBackgroundTasks = hasAnyRunningBackgroundTasks(backgroundAgentTasks)
  const teamBusy = useTeamPlanStore(state =>
    !!resolvedSessionId && hasActiveTeamWork(resolvedSessionId, state.bySession[resolvedSessionId], teamWorkbench),
  )
  const pendingPermission = sessionState?.pendingPermission
  const pendingById = sessionState?.pendingPermissions
  const pendingPermissions = useMemo(() => listPendingPermissions({
    pendingPermission: pendingPermission ?? null, pendingPermissions: pendingById,
  }), [pendingPermission, pendingById])
  const activeAskUserQuestionToolUseId =
    pendingPermissions
      .find((permission) => permission.toolName === 'AskUserQuestion')?.toolUseId ?? null
  const hasPendingPermissionCard = pendingPermissions.some(
    (permission) => permission.toolName !== 'AskUserQuestion',
  )
  const shouldFollowContentResize =
    isPreparingTurn ||
    streamingText.trim().length > 0 ||
    chatState === 'streaming' ||
    chatState === 'compacting' ||
    chatState === 'tool_executing' ||
    hasPendingPermissionCard ||
    (chatState === 'thinking' && Boolean(activeThinkingId))
  const appearanceSignature = useChatAppearanceStore((state) =>
    `${state.appearance.font}:${state.appearance.fontSize}:${state.appearance.width}`,
  )
  const previousAppearanceSignature = useRef(appearanceSignature)
  const readingPointRef = useRef<ReturnType<typeof captureReadingPoint>>(null)
  const pendingAppearanceScrollTop = useRef<number | null>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const scrollContentRef = useRef<HTMLDivElement>(null)
  // Select session caches during render, before child layout effects measure.
  // Rebinding a shared ref in the parent effect writes the new rows into the
  // outgoing session's cache and loses their initial measurements.
  const virtualItemHeights = useMemo(() => resolvedSessionId
    ? getHeightsForSession(resolvedSessionId)
    : new Map<string, number>(), [resolvedSessionId])
  const virtualItemMetricCache = useMemo(() => resolvedSessionId
    ? getMetricsForSession(resolvedSessionId)
    : new Map<string, VirtualRenderItemMetric>(), [resolvedSessionId])
  const liveFollowFrameRef = useRef<number | null>(null)
  const navigationHighlightTimerRef = useRef<number | null>(null)
  const workspaceOriginRestoreFrameRef = useRef<number | null>(null)
  const conversationFindRefreshTimerRef = useRef<number | null>(null)
  const conversationFindLastRefreshAtRef = useRef(0)
  const workspaceOriginSessionRef = useRef(resolvedSessionId)
  const lastAutoScrollAtRef = useRef(0)
  const lastContentResizeFollowHeightRef = useRef<number | null>(null)
  const shouldAutoScrollRef = useRef(true)
  const restoringBottomRef = useRef(false)
  const restoringScrollAnchorRef = useRef<SessionScrollAnchor | null>(null)
  const isProgrammaticScrollingRef = useRef(false)
  const ignoreProgrammaticScrollUntilRef = useRef(0)
  const ignoreProgrammaticScrollTopRef = useRef<number | null>(null)
  const userScrollIntentUntilRef = useRef(0)
  const disclosureLayoutUntilRef = useRef(0)
  const lastSessionIdRef = useRef<string | null | undefined>(undefined)
  const lastTailMessageIdBySessionRef = useRef(new Map<string, string | null>())
  const lastLiveFollowInputRef = useRef({
    sessionId: resolvedSessionId,
    messageCount: messages.length,
    streamingText,
    streamingToolInput,
  })
  const t = useTranslation()
  // Keep disclosure choices across virtualized row remounts and later turns.
  const [expandedChangeCards, setExpandedChangeCards] = useState<Record<string, boolean>>({})
  const [turnChangeCards, setTurnChangeCards] = useState<TurnChangeCardModel[]>([])
  // Read the latest history on open without invalidating every image row while
  // the active response streams.
  const getConversationImages = useCallback(() => resolvedSessionId ? resolveConversationImages(
    useChatStore.getState().sessions[resolvedSessionId]?.messages ?? EMPTY_MESSAGES,
    {
      sessionId: resolvedSessionId,
      baseUrl: getServerBaseUrl(),
      workDir: useWorkspaceContentStore.getState().statusBySession[resolvedSessionId]?.workDir,
      imageLabel: t('assistantOutputs.kind.image'),
      changedFilesByTurnId: new Map(turnChangeCards.map((card) => [card.target.messageId, card.checkpoint.code.filesChanged])),
    },
  ) : [], [resolvedSessionId, t, turnChangeCards])
  const [turnChangeLoadError, setTurnChangeLoadError] = useState<string | null>(null)
  const [workspaceChangesFallback, setWorkspaceChangesFallback] = useState<{
    sessionId: string
    files: WorkspaceChangedFile[] | null
  } | null>(null)
  const [turnActionErrors, setTurnActionErrors] = useState<Record<string, string>>({})
  const [isLoadingTurnChangeCards, setIsLoadingTurnChangeCards] = useState(false)
  const [pendingBranch, setPendingBranch] = useState<{ messageId: string; isCurrentVisit: () => boolean } | null>(null)
  const branchingMessageId = pendingBranch?.isCurrentVisit() ? pendingBranch.messageId : null
  const [rewindingTurnId, setRewindingTurnId] = useState<string | null>(null)
  const [turnUndo, setTurnUndo] = useState<TurnUndo | null>(null)
  const pendingUndo = useRef<TurnUndo | null>(null)
  const activeUndoRef = useRef<RewindState | null>(null)
  const isUndoPending = useCallback(() => Boolean(pendingUndo.current || activeUndoRef.current), [])
  useLayoutEffect(() => () => {
    pendingUndo.current?.controller?.abort()
    pendingUndo.current = null
    activeUndoRef.current = null
  }, [resolvedSessionId])
  const [isAwayFromLatest, setIsAwayFromLatest] = useState(false)
  const [virtualViewport, setVirtualViewport] = useState<VirtualViewport>({
    scrollTop: SCROLL_BOTTOM_SENTINEL,
    viewportHeight: VIRTUAL_DEFAULT_VIEWPORT_HEIGHT,
  })
  const [measuredItemsVersion, setMeasuredItemsVersion] = useState(0)
  const [navigationHighlight, setNavigationHighlight] = useState<{
    sessionId: string | null
    itemKey: string
    toolUseId?: string
    toolMessageId?: string
    permission?: ChatNavigationTarget['permission']
  } | null>(null)
  const highlightedNavigationItemKey = navigationHighlight?.sessionId === resolvedSessionId &&
    matchesNavigationPermission(sessionState, navigationHighlight.permission)
    ? navigationHighlight.itemKey : null
  const [programmaticNavigationItemId, setProgrammaticNavigationItemId] = useState<string | null>(null)
  const [activeConversationFindMatch, setActiveConversationFindMatch] = useState<ConversationFindMatch | null>(null)
  const conversationFindMatchesRef = useRef<ConversationFindMatch[]>([])
  const [messageListWidth, setMessageListWidth] = useState<number | null>(null)
  const turnInProgress =
    isPreparingTurn ||
    chatState !== 'idle' ||
    streamingText.trim().length > 0 ||
    Boolean(activeThinkingId) ||
    Boolean(sessionState?.activeToolUseId) ||
    Boolean(sessionState?.activeToolName)
  const isLean = useSessionStore(state => state.sessions.some(session => session.id === resolvedSessionId && session.agentProfile === 'lean'))
  const native = usesNativeAgent(sessionState)
  const canRewind = supportsTurnRewind(sessionState)
  const branchActionsDisabled = !supportsTranscriptBranch(sessionState) || isLean || isDirectAgentSession || isSideChatSession ||
    turnInProgress || hasRunningBackgroundTasks || teamBusy
  const hasCompactingDivider = messages.some((message) =>
    message.type === 'compact_summary' && message.phase === 'compacting')

  useEffect(() => () => {
    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current)
    }
    if (navigationHighlightTimerRef.current !== null) {
      window.clearTimeout(navigationHighlightTimerRef.current)
    }
    if (workspaceOriginRestoreFrameRef.current !== null) {
      cancelAnimationFrame(workspaceOriginRestoreFrameRef.current)
    }
    if (conversationFindRefreshTimerRef.current !== null) {
      window.clearTimeout(conversationFindRefreshTimerRef.current)
    }
    clearConversationFindHighlights()
  }, [])

  useLayoutEffect(() => {
    const messageList = messageListRef.current
    if (!messageList) return

    const updateWidth = (width: number) => {
      const roundedWidth = Math.round(width)
      if (roundedWidth <= 0) return
      setMessageListWidth((current) => current === roundedWidth ? current : roundedWidth)
    }

    updateWidth(messageList.getBoundingClientRect().width || messageList.clientWidth)
    if (typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === messageList)
      if (entry) updateWidth(entry.contentRect.width)
    })
    observer.observe(messageList)
    return () => observer.disconnect()
  }, [])

  const syncVirtualViewportFromContainer = useCallback((container: HTMLElement) => {
    const nextScrollTop = container.scrollTop
    const nextViewportHeight = container.clientHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
    setVirtualViewport((current) => {
      if (
        Math.abs(current.scrollTop - nextScrollTop) < 1 &&
        Math.abs(current.viewportHeight - nextViewportHeight) < 1
      ) {
        return current
      }
      return {
        scrollTop: nextScrollTop,
        viewportHeight: nextViewportHeight,
      }
    })
  }, [])

  const scrollToBottom = useCallback(() => {
    restoringScrollAnchorRef.current = null
    restoringBottomRef.current = true
    shouldAutoScrollRef.current = true
    isProgrammaticScrollingRef.current = true
    ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
    lastAutoScrollAtRef.current = performance.now()
    const container = scrollContainerRef.current
    if (container) {
      setScrollToBottomWithoutLayoutRead(container)
      ignoreProgrammaticScrollTopRef.current = container.scrollTop
    }
    setVirtualViewport((current) => ({
      scrollTop: SCROLL_BOTTOM_SENTINEL,
      viewportHeight: current.viewportHeight,
    }))
    if (container && resolvedSessionId) {
      sessionScrollSnapshots.set(resolvedSessionId, {
        scrollTop: container.scrollTop,
        wasAtBottom: true,
      })
    }
    setIsAwayFromLatest(false)
    // Keep this path to one native scroll write. A second write in the next
    // frame can fight Chromium's scroll anchoring at fractional Windows DPI.
    requestAnimationFrame(() => {
      isProgrammaticScrollingRef.current = false
    })
  }, [resolvedSessionId])

  const requestLiveFollow = useCallback(() => {
    if (!shouldAutoScrollRef.current || liveFollowFrameRef.current !== null) return

    liveFollowFrameRef.current = requestAnimationFrame(() => {
      liveFollowFrameRef.current = null
      const container = scrollContainerRef.current
      if (!container || !shouldAutoScrollRef.current) return

      const bottomScrollTop = getBottomScrollTop(container)
      const bottomGap = bottomScrollTop - container.scrollTop
      if (Math.abs(bottomGap) > LIVE_FOLLOW_BOTTOM_GAP_TOLERANCE_PX) {
        isProgrammaticScrollingRef.current = true
        ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
        lastAutoScrollAtRef.current = performance.now()
        setScrollTopWithoutLayoutRead(container, bottomScrollTop)
        ignoreProgrammaticScrollTopRef.current = container.scrollTop
        setVirtualViewport((current) => ({
          scrollTop: container.scrollTop,
          viewportHeight: container.clientHeight || current.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT,
        }))
        requestAnimationFrame(() => {
          isProgrammaticScrollingRef.current = false
        })
      }

      if (resolvedSessionId) {
        sessionScrollSnapshots.set(resolvedSessionId, {
          scrollTop: container.scrollTop,
          wasAtBottom: true,
        })
      }
      setIsAwayFromLatest(false)
    })
  }, [resolvedSessionId])

  const releaseBottomRestoration = useCallback(() => {
    restoringBottomRef.current = false
    // A reader action can arrive between ResizeObserver and its queued frame.
    // Cancel only idle restoration; live output keeps its existing follow rules.
    if (!shouldFollowContentResize && liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current)
      liveFollowFrameRef.current = null
    }
  }, [shouldFollowContentResize])

  const flushMeasuredHeightVersion = useCallback(() => {
    setMeasuredItemsVersion((version) => version + 1)
  }, [])

  const handleVirtualItemHeightChange = useCallback((itemKey: string, height: number, initial = false) => {
    const measuredHeight = Math.max(height, VIRTUAL_MIN_ITEM_HEIGHT)
    const previousHeight = virtualItemHeights.get(itemKey)
    if (
      previousHeight !== undefined &&
      Math.abs(previousHeight - measuredHeight) <= RESIZE_OBSERVER_JITTER_MAX_DELTA_PX
    ) return

    virtualItemHeights.set(itemKey, measuredHeight)
    // A row changing height while the reader follows the tail moves the bottom.
    // Re-pin whatever caused it (a permission card, a reloaded transcript
    // measuring in after the reply, a tool result settling), not only live
    // output: content-resize follow is otherwise off in idle reading sessions.
    // Growth the reader just asked for by opening a block stays theirs (#1177).
    if (shouldAutoScrollRef.current && performance.now() >= disclosureLayoutUntilRef.current) {
      requestLiveFollow()
    }

    // Mount measurements commit before paint; observer measurements must update
    // offsets and restore the reading anchor in the same frame as the new height.
    if (initial) flushMeasuredHeightVersion()
    else flushSync(flushMeasuredHeightVersion)
  }, [flushMeasuredHeightVersion, requestLiveFollow, virtualItemHeights])

  const updateAutoScrollState = useCallback(() => {
    // Ignore scroll events triggered by our own programmatic scrolling to
    // prevent the jump-to-latest button from flickering during auto-scroll.
    const container = scrollContainerRef.current
    if (!container) return
    if (restoringScrollAnchorRef.current) {
      // Native anchoring/scroll clamping can emit scroll during remeasurement.
      // Only an explicit reader action ends restoration, not a timer or resize.
      syncVirtualViewportFromContainer(container)
      return
    }
    const matchesProgrammaticScrollTop =
      ignoreProgrammaticScrollTopRef.current !== null &&
      Math.abs(container.scrollTop - ignoreProgrammaticScrollTopRef.current) < 1
    const shouldIgnoreRecentProgrammaticScroll =
      matchesProgrammaticScrollTop &&
      (
        isProgrammaticScrollingRef.current ||
        performance.now() < ignoreProgrammaticScrollUntilRef.current
      )
    if (shouldIgnoreRecentProgrammaticScroll) {
      syncVirtualViewportFromContainer(container)
      return
    }
    if (performance.now() < userScrollIntentUntilRef.current) {
      setProgrammaticNavigationItemId(null)
    }
    syncVirtualViewportFromContainer(container)
    const isAtBottom = isNearScrollBottom(container)
    const isFollowingLayoutShift =
      shouldAutoScrollRef.current &&
      !isAtBottom &&
      (restoringBottomRef.current || (
        hasPendingPermissionCard && performance.now() >= userScrollIntentUntilRef.current
      ))
    if (isFollowingLayoutShift) return

    shouldAutoScrollRef.current = isAtBottom
    setIsAwayFromLatest(!isAtBottom)

    if (resolvedSessionId) {
      rememberSessionScroll(resolvedSessionId, container, isAtBottom)
    }
  }, [hasPendingPermissionCard, resolvedSessionId, syncVirtualViewportFromContainer])

  /**
   * Expanding a collapsed block is the reader rearranging their own view, not
   * the model producing output — so the live-follow must not treat the height
   * jump as new content and yank the transcript to the bottom (#1177).
   *
   * Deliberately not `userScrollIntentUntilRef`: that one is set by any
   * pointerdown on the scroller, so reusing it would suppress content-resize
   * follow on every stray click and turn "no jump" into "randomly stops
   * following".
   */
  const handleDisclosureToggle = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target
    const trigger = target instanceof Element ? target.closest(CHAT_DISCLOSURE_SELECTOR) : null
    if (!trigger) return
    const openingOffset = shouldAutoScrollRef.current && trigger.getAttribute('aria-expanded') === 'false'
      ? trigger.getBoundingClientRect().top - event.currentTarget.getBoundingClientRect().top
      : null

    releaseBottomRestoration()
    restoringScrollAnchorRef.current = null
    disclosureLayoutUntilRef.current = performance.now() + DISCLOSURE_FOLLOW_SUPPRESS_MS

    // Suppression only covers the resize frame. Once the block is open the
    // container is no longer at the bottom, and the next streamed token would
    // pull it back down and throw the reader out again — so re-decide whether
    // we are still following, exactly as a wheel gesture would.
    requestAnimationFrame(() => {
      // The expansion's resize has landed by now, so hand follow back before the
      // next token arrives — suppression must never outlive the reader's click.
      disclosureLayoutUntilRef.current = 0
      const container = scrollContainerRef.current
      if (!container) return
      if (openingOffset !== null && shouldAutoScrollRef.current && container.contains(trigger) && trigger.getAttribute('aria-expanded') === 'true') {
        const shift = trigger.getBoundingClientRect().top - container.getBoundingClientRect().top - openingOffset
        if (shift < -LIVE_FOLLOW_BOTTOM_GAP_TOLERANCE_PX) {
          setScrollTopWithoutLayoutRead(container, container.scrollTop + shift)
        }
      }
      const atBottom = isNearScrollBottom(container)
      shouldAutoScrollRef.current = atBottom
      setIsAwayFromLatest(!atBottom)
      syncVirtualViewportFromContainer(container)
    })
  }, [releaseBottomRestoration, syncVirtualViewportFromContainer])

  const markUserScrollIntent = useCallback(() => {
    releaseBottomRestoration()
    restoringScrollAnchorRef.current = null
    userScrollIntentUntilRef.current = performance.now() + USER_SCROLL_INTENT_WINDOW_MS
  }, [releaseBottomRestoration])

  const handleWheelScrollIntent = useCallback((event: { deltaY: number }) => {
    markUserScrollIntent()
    if (event.deltaY < 0) {
      shouldAutoScrollRef.current = false
      setIsAwayFromLatest(true)
    }
  }, [markUserScrollIntent])

  const handleKeyDownScrollIntent = useCallback((event: { key: string; shiftKey: boolean }) => {
    const isUpwardScrollKey =
      event.key === 'ArrowUp' ||
      event.key === 'PageUp' ||
      event.key === 'Home' ||
      (event.key === ' ' && event.shiftKey)
    const isScrollKey = isUpwardScrollKey ||
      event.key === 'ArrowDown' ||
      event.key === 'PageDown' ||
      event.key === 'End' ||
      event.key === ' '
    if (!isScrollKey) return

    markUserScrollIntent()
    if (isUpwardScrollKey) {
      shouldAutoScrollRef.current = false
      setIsAwayFromLatest(true)
    }
  }, [markUserScrollIntent])

  useLayoutEffect(() => {
    if (lastSessionIdRef.current !== resolvedSessionId) {
      if (lastSessionIdRef.current !== undefined) {
        setTurnUndo(null)
        setTurnChangeCards(EMPTY_TURN_CHANGE_CARDS)
        setTurnActionErrors({})
        setTurnChangeLoadError(null)
        setRewindingTurnId(null)
      }
      const snapshot = resolvedSessionId ? sessionScrollSnapshots.get(resolvedSessionId) : undefined
      restoringScrollAnchorRef.current = snapshot?.wasAtBottom ? null : snapshot?.anchor ?? null
      shouldAutoScrollRef.current = snapshot?.wasAtBottom ?? true
      restoringBottomRef.current = shouldAutoScrollRef.current
      lastSessionIdRef.current = resolvedSessionId
      setProgrammaticNavigationItemId(null)
      if (resolvedSessionId) getHeightsForSession(resolvedSessionId, appearanceSignature)
      lastContentResizeFollowHeightRef.current = null
      if (liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current)
        liveFollowFrameRef.current = null
      }
      setMeasuredItemsVersion((version) => version + 1)

      const container = scrollContainerRef.current
      if (container && snapshot && !snapshot.wasAtBottom) {
        if (!snapshot.anchor) {
          ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
          ignoreProgrammaticScrollTopRef.current = snapshot.scrollTop
          setScrollTopWithoutLayoutRead(container, snapshot.scrollTop)
        }
        setVirtualViewport((current) => ({
          scrollTop: snapshot.scrollTop,
          viewportHeight: container.clientHeight || current.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT,
        }))
        setIsAwayFromLatest(true)
      } else if (container) {
        // Switch to a session we were at the bottom of (or first visit): write
        // the bottom sentinel without going through scrollToBottom's read path,
        // so we never force a layout flush during the switch's commit.
        ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
        ignoreProgrammaticScrollTopRef.current = null
        lastAutoScrollAtRef.current = performance.now()
        shouldAutoScrollRef.current = true
        setScrollToBottomWithoutLayoutRead(container)
        setVirtualViewport((current) => ({
          scrollTop: SCROLL_BOTTOM_SENTINEL,
          viewportHeight: container.clientHeight || current.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT,
        }))
        setIsAwayFromLatest(false)
        if (resolvedSessionId) {
          sessionScrollSnapshots.set(resolvedSessionId, {
            scrollTop: container.scrollTop,
            wasAtBottom: true,
          })
        }
      } else {
        // No container yet (initial mount before ref settles): fall back to the
        // existing scrollToBottom path which is safe pre-mount.
        scrollToBottom()
      }
    }
  }, [appearanceSignature, resolvedSessionId, scrollToBottom])

  const tailMessage = messages[messages.length - 1] ?? null
  const tailMessageId = tailMessage?.id ?? null
  const tailMessageType = tailMessage?.type ?? null

  useEffect(() => {
    if (!resolvedSessionId) return

    const previousTailMessageId = lastTailMessageIdBySessionRef.current.get(resolvedSessionId)
    lastTailMessageIdBySessionRef.current.set(resolvedSessionId, tailMessageId)
    if (previousTailMessageId === undefined || previousTailMessageId === tailMessageId) return

    if (tailMessageType === 'user_text') {
      scrollToBottom()
    }
  }, [resolvedSessionId, scrollToBottom, tailMessageId, tailMessageType])

  useEffect(() => {
    const previousInput = lastLiveFollowInputRef.current
    lastLiveFollowInputRef.current = {
      sessionId: resolvedSessionId,
      messageCount: messages.length,
      streamingText,
      streamingToolInput,
    }
    // Session restoration already owns the initial/switch scroll. Only live
    // transitions within the same session enter the coalesced follow path.
    if (
      previousInput.sessionId !== resolvedSessionId ||
      (
        previousInput.messageCount === messages.length &&
        previousInput.streamingText === streamingText &&
        previousInput.streamingToolInput === streamingToolInput
      )
    ) {
      return
    }
    if (!shouldAutoScrollRef.current) {
      setIsAwayFromLatest(true)
      return
    }

    requestLiveFollow()
  }, [messages.length, requestLiveFollow, resolvedSessionId, streamingText, streamingToolInput])

  const handleJumpToLatest = useCallback(() => {
    setProgrammaticNavigationItemId(null)
    scrollToBottom()
  }, [scrollToBottom])

  useEffect(() => {
    const content = scrollContentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver((entries) => {
      const nextHeight = entries[0]?.contentRect.height
      if (typeof nextHeight === 'number' && Number.isFinite(nextHeight)) {
        const previousFollowHeight = lastContentResizeFollowHeightRef.current
        if (
          previousFollowHeight !== null &&
          Math.abs(nextHeight - previousFollowHeight) <= RESIZE_OBSERVER_JITTER_MAX_DELTA_PX
        ) {
          return
        }
        lastContentResizeFollowHeightRef.current = nextHeight
      }
      if (restoringScrollAnchorRef.current) {
        // Non-virtual rows can settle after the switch's layout effect too.
        // Reapply the saved reading anchor before paint, as measured rows do.
        flushSync(flushMeasuredHeightVersion)
        return
      }
      // Short lists have no measured-row callback. Keep a restored tail pinned
      // through late layout, until the reader interacts with the transcript.
      // Idle disclosures can fetch more content long after their click frame.
      if (!shouldFollowContentResize && !restoringBottomRef.current) return
      if (!shouldAutoScrollRef.current) return
      // The reader just opened something: the growth is theirs, not the model's.
      if (performance.now() < disclosureLayoutUntilRef.current) return
      requestLiveFollow()
    })
    observer.observe(content)

    return () => observer.disconnect()
  }, [flushMeasuredHeightVersion, requestLiveFollow, shouldFollowContentResize])

  // Touch-H5 only: the visual-viewport fit (touchH5.ts) shrinks the scroll
  // container when the soft keyboard opens. If the user was reading the tail,
  // keep the latest message pinned above the keyboard instead of letting the
  // shorter container cut it off.
  useEffect(() => {
    if (!isTouchH5Document()) return
    const container = scrollContainerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      if (!shouldAutoScrollRef.current) return
      requestLiveFollow()
    })
    observer.observe(container)

    return () => observer.disconnect()
  }, [requestLiveFollow])

  const {
    toolResultMap,
    reusedToolUseIds,
    childToolCallsByParent,
    renderItems,
    supersededAskUserQuestionIds,
  } = useMemo(
    () => buildRenderModel(messages, activeAskUserQuestionToolUseId, {
      pendingPermissions,
      hideTeamCoordinationTools: !isDirectAgentSession,
      teamMemberNames,
      teamTaskWindows,
      teamName: activeTeamName ?? teamSnapshot?.team.name,
      teamStartedAt: activeTeamStartedAt,
    }),
    [
      activeAskUserQuestionToolUseId,
      pendingPermissions,
      activeTeamName,
      activeTeamStartedAt,
      isDirectAgentSession,
      messages,
      teamMemberNames,
      teamSnapshot?.team.name,
      teamTaskWindows,
    ],
  )
  // Task notifications have no issuer. A report indexed by a reused id
  // would override even a correctly attributed result on every agent card.
  const { agentTaskNotifications, agentTaskStatuses } = useMemo(() => {
    const notifications = sessionState?.agentTaskNotifications ?? EMPTY_AGENT_TASK_NOTIFICATIONS
    const statuses: Record<string, BackgroundAgentTask['status']> = {}
    for (const task of Object.values(backgroundAgentTasks ?? {})) {
      if (task.toolUseId && !reusedToolUseIds.has(task.toolUseId)) statuses[task.toolUseId] = task.status
    }
    return {
      agentTaskStatuses: statuses,
      agentTaskNotifications: reusedToolUseIds.size
        ? Object.fromEntries(Object.entries(notifications).filter(([id]) => !reusedToolUseIds.has(id)))
        : notifications,
    }
  }, [backgroundAgentTasks, reusedToolUseIds, sessionState?.agentTaskNotifications])
  const teamMatch = useMemo(
    () => teamCardForSnapshot(teamSnapshot, renderItems),
    [teamSnapshot, renderItems],
  )
  const teamCardCheck = useTeamCardCheck(resolvedSessionId, teamSnapshot?.team, teamMatch?.verifyAt)
  // Defer the per-message branchable / completed-turn computations so the first
  // commit on tab switch can render the virtualization window without doing two
  // additional O(N) walks synchronously. They re-run in a low-priority render
  // once the initial frame is painted.
  const deferredMessages = useDeferredValue(messages)
  const branchableMessageTargets = useMemo(
    () => branchActionsDisabled
      ? new Map<string, BranchableMessageTarget>()
      : getBranchableMessageTargets(deferredMessages),
    [branchActionsDisabled, deferredMessages],
  )
  const completedTurnTargets = useMemo(
    () => getCompletedTurnTargets(deferredMessages),
    [deferredMessages],
  )
  const turnCompletionByMessageId = useMemo(
    () => buildTurnCompletionByMessageId(deferredMessages, { turnActive: chatState !== 'idle' }),
    [deferredMessages, chatState],
  )
  const latestCompletedTurnId =
    completedTurnTargets.length > 0
      ? completedTurnTargets[completedTurnTargets.length - 1]?.messageId ?? null
      : null
  const visibleTurnChangeCards = hasRunningBackgroundTasks ? EMPTY_TURN_CHANGE_CARDS : turnChangeCards
  const turnCardsByRenderIndex = useMemo(
    () => buildTurnCardInsertionMap(renderItems, visibleTurnChangeCards),
    [renderItems, visibleTurnChangeCards],
  )
  const changedFilesByRenderIndex = useMemo(
    () => buildChangedFilesByRenderIndex(renderItems, turnChangeCards),
    [renderItems, turnChangeCards],
  )
  // No checkpoint is coming for this view; the disk alone has to vouch for outputs.
  // While one is still loading, nothing unproven is shown instead.
  const turnEvidenceUnavailable = isDirectAgentSession || turnChangeLoadError !== null || workspaceChangesFallback !== null
  const turnOutputOwnerIndexes = useMemo(
    () => buildTurnOutputOwnerIndexes(renderItems, turnChangeCards),
    [renderItems, turnChangeCards],
  )
  const hasTrailingStreamingItem = streamingText.trim().length > 0
  const tail = renderItems[renderItems.length - 1]
  const waitingForPostToolText = chatState === 'streaming' && !hasTrailingStreamingItem &&
    !activeThinkingId && tail?.kind === 'tool_group' &&
    tail.toolCalls.every(tool => toolResultForCall(tool, toolResultMap))
  const turnRailPositions = useMemo(
    () => buildTurnRailPositions(renderItems, { hasTrailingStreamingItem }),
    [renderItems, hasTrailingStreamingItem],
  )
  const streamingRailPosition = trailingStreamingRailPosition(turnRailPositions)
  // The rail is the progress indicator: whichever segment the turn is currently
  // working in carries the running state, so it sits next to the work it
  // describes instead of in a separate strip somewhere else on screen.
  const showsTurnStatusLine = hasApiRetry
    || hasStreamingFallback
    || isPreparingTurn
    || waitingForPostToolText
    || chatState === 'tool_executing'
    || (chatState === 'thinking' && !activeThinkingId)
    || (!isDirectAgentSession && sessionState?.liveGeneration?.firstAt !== undefined &&
      (chatState === 'streaming' || chatState === 'thinking'))
  const renderItemKeys = useMemo(
    () => renderItems.map(getRenderItemKey),
    [renderItems],
  )
  const committedGroupKeys = useRef<{ sessionId: string | null | undefined; byTool: Map<string, string> }>({ sessionId: resolvedSessionId, byTool: new Map() })
  const groupMountKeys = useMemo(() => {
    const previous = committedGroupKeys.current.sessionId === resolvedSessionId
      ? committedGroupKeys.current.byTool : new Map<string, string>()
    const keys = new Map<string, string>()
    const byTool = new Map<string, string>()
    const used = new Set<string>()
    for (const item of renderItems) {
      if (item.kind !== 'tool_group') continue
      // A prepend can rename a group. Prefer its mounted key, then look for
      // a surviving execution whose disclosure was saved before a remount.
      const toolKeys = item.toolCalls.map(tool =>
        disclosureKeyFor(resolvedSessionId, 'activity', tool.id, tool.toolUseId) ?? tool.id)
      const retained = toolKeys.map(toolKey => previous.get(toolKey)).find(key => key && !used.has(key))
      const key = retained ?? toolKeys.find(toolKey => !used.has(toolKey) && getDisclosure(toolKey) !== undefined)
        ?? toolKeys[0] ?? `activity:${item.id}`
      const uniqueKey = used.has(key) ? `${key}:${keys.size}` : key
      used.add(uniqueKey)
      keys.set(item.id, uniqueKey)
      for (const toolKey of toolKeys) byTool.set(toolKey, uniqueKey)
    }
    return { keys, byTool }
  }, [renderItems, resolvedSessionId])
  useLayoutEffect(() => {
    committedGroupKeys.current = { sessionId: resolvedSessionId, byTool: groupMountKeys.byTool }
  }, [groupMountKeys, resolvedSessionId])
  const renderItemMetrics = useMemo(
    () => renderItems.map((item, index) => {
      const key = renderItemKeys[index]!
      const signature = getRenderItemMetricSignature(item)
      const cached = virtualItemMetricCache.get(key)
      if (cached?.signature === signature) return cached

      const metric = {
        signature,
        contentWeight: getRenderItemContentWeight(item),
        estimatedHeight: estimateRenderItemHeight(item),
      }
      virtualItemMetricCache.set(key, metric)
      return metric
    }),
    [renderItemKeys, renderItems, virtualItemMetricCache],
  )
  const virtualized = shouldVirtualizeRenderItems(renderItemMetrics)
  // Compare against the last committed list, so an interrupted render cannot
  // become the source of measured geometry for a later history reload.
  const previousRenderItemsRef = useRef<{
    sessionId: string | null | undefined
    keys: string[]
    items: RenderItem[]
    virtualized: boolean
  }>({ sessionId: resolvedSessionId, keys: [], items: [], virtualized })
  useMemo(() => {
    const previous = previousRenderItemsRef.current
    if (previous.sessionId !== resolvedSessionId || haveSameRenderItemKeys(previous.keys, renderItemKeys)) return
    carryMeasuredHeightsToRenamedItems(
      virtualItemHeights,
      previous.keys,
      previous.items.map(item => getRenderItemReloadSignature(item, resolvedSessionId)),
      renderItemKeys,
      renderItems.map(item => getRenderItemReloadSignature(item, resolvedSessionId)),
    )
  }, [renderItemKeys, renderItems, resolvedSessionId, virtualItemHeights])
  useLayoutEffect(() => {
    previousRenderItemsRef.current = { sessionId: resolvedSessionId, keys: renderItemKeys, items: renderItems, virtualized }
  }, [renderItemKeys, renderItems, resolvedSessionId, virtualized])
  // A history reload or checkpoint refresh after a reply rewrites the rows while
  // the chat is idle, where neither the streaming follow nor the message-count
  // follow runs. A reader who was at the bottom stays there.
  const lastFollowedRenderItemKeysRef = useRef<{
    sessionId: string | null | undefined
    keys: string[]
  }>({ sessionId: resolvedSessionId, keys: renderItemKeys })
  useEffect(() => {
    const previous = lastFollowedRenderItemKeysRef.current
    lastFollowedRenderItemKeysRef.current = { sessionId: resolvedSessionId, keys: renderItemKeys }
    // Same rows under the same keys (a streaming delta, a status tick) are
    // followed by the live paths above; only rows added, removed or renamed
    // need this one.
    if (previous.sessionId !== resolvedSessionId || haveSameRenderItemKeys(previous.keys, renderItemKeys)) return
    if (!shouldAutoScrollRef.current) return
    requestLiveFollow()
  }, [renderItemKeys, requestLiveFollow, resolvedSessionId])
  const conversationNavigationItems = useMemo(() => {
    const sources = renderItems.flatMap((item, renderIndex) => item.kind === 'message'
      ? [{
          message: item.message,
          renderIndex,
          renderItemKey: getRenderItemKey(item),
        }]
      : [])

    return buildConversationNavigationItems(sources)
  }, [renderItems])
  // Introducing virtual spacers can reset native scrollTop even on a tail append.
  // Use the same visible row as a prepend, before mounting the new window.
  const previousLayout = previousRenderItemsRef.current
  const previousKeys = previousLayout.keys
  const prepended = previousKeys.length > 0 && renderItemKeys.length > previousKeys.length &&
    previousKeys[0] !== renderItemKeys[0] && renderItemKeys.includes(previousKeys[0]!)
  const savedRow = resolvedSessionId && !shouldAutoScrollRef.current &&
    previousLayout.sessionId === resolvedSessionId && (prepended || previousLayout.virtualized !== virtualized)
    ? sessionScrollSnapshots.get(resolvedSessionId)?.anchor : undefined
  const layoutAnchor = savedRow && renderItemKeys.includes(savedRow.itemKey) ? savedRow : undefined
  const scrollAnchor = lastSessionIdRef.current !== resolvedSessionId
    ? (resolvedSessionId ? sessionScrollSnapshots.get(resolvedSessionId)?.anchor : null)
    : restoringScrollAnchorRef.current ?? layoutAnchor
  const virtualTranscriptWindow = useMemo(
    () => buildVirtualTranscriptWindow(
      renderItems,
      renderItemKeys,
      renderItemMetrics,
      virtualItemHeights,
      virtualViewport,
      virtualized,
      scrollAnchor,
    ),
    [measuredItemsVersion, renderItemKeys, renderItemMetrics, renderItems, scrollAnchor, virtualItemHeights, virtualized, virtualViewport],
  )

  useLayoutEffect(() => {
    if (layoutAnchor) restoringScrollAnchorRef.current ??= layoutAnchor
    const anchor = restoringScrollAnchorRef.current
    const container = scrollContainerRef.current
    if (!container || !resolvedSessionId || container.clientHeight <= 0) return
    if (!anchor) {
      // Capture the committed window after a jump, or after opening details
      // moves the reader away from the bottom without a scroll event.
      if (isAwayFromLatest && !shouldAutoScrollRef.current) rememberSessionScroll(resolvedSessionId, container, false)
      return
    }
    const row = [...container.querySelectorAll<HTMLElement>('[data-chat-render-item-key]')]
      .find((node) => node.dataset.chatRenderItemKey === anchor.itemKey)
    if (!row || row.getBoundingClientRect().height <= 0) return
    const correction = row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset
    if (Math.abs(correction) >= 1) {
      setScrollTopWithoutLayoutRead(container, container.scrollTop + correction)
    }
    ignoreProgrammaticScrollTopRef.current = container.scrollTop
    // Do not enqueue a layout update on an already aligned render. The render
    // model can refresh without a geometry change (e.g. checkpoint hydration).
    if (Math.abs(virtualViewport.scrollTop - container.scrollTop) >= 1 || virtualViewport.viewportHeight !== container.clientHeight) {
      syncVirtualViewportFromContainer(container)
    }
    sessionScrollSnapshots.set(resolvedSessionId, { scrollTop: container.scrollTop, wasAtBottom: false, anchor })
  }, [isAwayFromLatest, layoutAnchor, measuredItemsVersion, resolvedSessionId, syncVirtualViewportFromContainer, virtualTranscriptWindow, virtualViewport])

  useLayoutEffect(() => {
    // Sample the committed window on scroll, before any appearance changes
    // apply their new line breaks.
    if (previousAppearanceSignature.current !== appearanceSignature) return
    const container = scrollContainerRef.current
    readingPointRef.current = container && !shouldAutoScrollRef.current
      ? captureReadingPoint(container) : null
  }, [appearanceSignature, resolvedSessionId, virtualViewport])

  useLayoutEffect(() => {
    // Replacing a live paragraph moves its Range to the parent element. Only
    // that case needs a new hit test; appended text below a settled line does not.
    const point = readingPointRef.current
    if (!point || point.range.startContainer.nodeType === Node.TEXT_NODE ||
      previousAppearanceSignature.current !== appearanceSignature) return
    const container = scrollContainerRef.current
    readingPointRef.current = container && !shouldAutoScrollRef.current
      ? captureReadingPoint(container) : null
  }, [appearanceSignature, streamingText])

  useLayoutEffect(() => {
    if (previousAppearanceSignature.current === appearanceSignature) return
    previousAppearanceSignature.current = appearanceSignature
    const container = scrollContainerRef.current
    if (resolvedSessionId) getHeightsForSession(resolvedSessionId, appearanceSignature)
    if (!container) return

    // Convert the reflowed line back to the existing row anchor. If Markdown
    // replaced the text node, keep the usual pixel-based restoration instead.
    const point = readingPointRef.current
    const node = point?.range.startContainer
    const row = node?.parentElement?.closest<HTMLElement>('[data-chat-render-item-key]')
    if (!shouldAutoScrollRef.current && point && node?.nodeType === Node.TEXT_NODE &&
      row?.dataset.chatRenderItemKey && container.contains(row)) {
      const line = point.range.getBoundingClientRect()
      if (line.height > 0) {
        restoringScrollAnchorRef.current = {
          itemKey: row.dataset.chatRenderItemKey,
          offset: point.offset - (line.top - row.getBoundingClientRect().top),
        }
      }
    }
    if (!virtualTranscriptWindow.enabled) {
      if (restoringScrollAnchorRef.current) setMeasuredItemsVersion((version) => version + 1)
      return
    }

    // Off-screen rows retain no valid measurements after a font/measure change.
    // Re-measure mounted rows before paint and preserve the reader's row plus
    // its intra-row offset while the spacer above it returns to estimates.
    virtualItemHeights.clear()
    for (const node of container.querySelectorAll<HTMLElement>('[data-virtual-message-item]')) {
      const height = node.getBoundingClientRect().height
      if (Number.isFinite(height) && height > 0) virtualItemHeights.set(node.dataset.virtualMessageItem!, Math.max(height, VIRTUAL_MIN_ITEM_HEIGHT))
    }
    setMeasuredItemsVersion((version) => version + 1)
    if (restoringScrollAnchorRef.current) return
    const oldOffsets = virtualTranscriptWindow.offsets
    const oldScrollTop = virtualViewport.scrollTop
    let anchorIndex = 0
    while (anchorIndex + 1 < renderItemKeys.length && oldOffsets[anchorIndex + 1]! <= oldScrollTop) anchorIndex += 1
    const offsets = buildVirtualItemOffsets(renderItemKeys, renderItemMetrics, virtualItemHeights)
    const intraRowOffset = Math.max(0, oldScrollTop - (oldOffsets[anchorIndex] ?? 0))
    const rowHeight = (offsets[anchorIndex + 1] ?? 0) - (offsets[anchorIndex] ?? 0)
    const nextScrollTop = shouldAutoScrollRef.current
      ? SCROLL_BOTTOM_SENTINEL
      : (offsets[anchorIndex] ?? 0) + Math.min(intraRowOffset, Math.max(0, rowHeight - 1))
    ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
    ignoreProgrammaticScrollTopRef.current = nextScrollTop
    pendingAppearanceScrollTop.current = nextScrollTop
    setVirtualViewport((current) => ({ ...current, scrollTop: nextScrollTop }))
  }, [appearanceSignature, renderItemKeys, renderItemMetrics, resolvedSessionId, virtualItemHeights, virtualTranscriptWindow, virtualViewport.scrollTop])

  useLayoutEffect(() => {
    const target = pendingAppearanceScrollTop.current
    if (target === null || !scrollContainerRef.current) return
    pendingAppearanceScrollTop.current = null
    setScrollTopWithoutLayoutRead(scrollContainerRef.current, target)
    ignoreProgrammaticScrollTopRef.current = scrollContainerRef.current.scrollTop
  }, [measuredItemsVersion])

  const activeConversationNavigationItemId = useMemo(
    () => isAwayFromLatest
      ? getActiveConversationNavigationItemId(
          conversationNavigationItems,
          virtualTranscriptWindow.offsets,
          virtualViewport.scrollTop,
          virtualViewport.viewportHeight,
        )
      : null,
    [conversationNavigationItems, isAwayFromLatest, virtualTranscriptWindow.offsets, virtualViewport],
  )
  const visibleConversationNavigationItemId =
    programmaticNavigationItemId && conversationNavigationItems.some((item) => item.id === programmaticNavigationItemId)
      ? programmaticNavigationItemId
      : activeConversationNavigationItemId
  const conversationNavigationMode: ConversationNavigationMode =
    messageListWidth === null || messageListWidth >= CONVERSATION_NAVIGATION_FULL_MIN_WIDTH_PX
      ? 'full'
      : messageListWidth >= CONVERSATION_NAVIGATION_COMPACT_MIN_WIDTH_PX
        ? 'compact'
        : 'edge'
  const showConversationNavigator =
    !mobileLayout &&
    !isTouchH5Document() &&
    conversationNavigationItems.length >= CONVERSATION_NAVIGATION_MIN_ITEMS
  // Match the composer/header gutters when no navigation rail is present.
  // The navigator deliberately reserves extra room outside the reading column.
  const chatScrollPaddingClass = mobileLayout
    ? 'px-3 py-4'
    : compact
      ? showConversationNavigator && conversationNavigationMode === 'full'
        ? 'pb-5 px-20 py-3'
        : showConversationNavigator && conversationNavigationMode === 'compact'
          ? 'pb-5 px-12 py-3'
          : showConversationNavigator && conversationNavigationMode === 'edge'
            ? 'pb-5 px-7 py-3'
            : 'px-4 py-3 pb-5'
      : showConversationNavigator && conversationNavigationMode === 'full'
        ? 'px-20 py-4'
        : showConversationNavigator && conversationNavigationMode === 'compact'
          ? 'px-12 py-4'
          : showConversationNavigator && conversationNavigationMode === 'edge'
            ? 'px-7 py-4'
            : 'px-6 py-4'
  const phoneWorkspace = getPhoneWorkspace()
  const localConversationOnly = Boolean(phoneWorkspace?.projectRoot)
  const canOpenUndo = canRewind && !isDirectAgentSession && !isSideChatSession && checkpointHistoryReady &&
    turnUndoReady(sessionState, phoneWorkspace, teamBusy || hasRunningBackgroundTasks)
  const confirmTurnCard = canRewind && (canOpenUndo || rewindingTurnId) && turnUndo &&
    turnUndo.source.sessionId === resolvedSessionId && isRewindHostCurrent(turnUndo.source) &&
    visibleTurnChangeCards.includes(turnUndo.card) ? turnUndo.card : null
  useLayoutEffect(() => {
    if (turnUndo && !confirmTurnCard && !rewindingTurnId) {
      turnUndo.controller?.abort()
      if (pendingUndo.current === turnUndo) pendingUndo.current = null
      setTurnUndo(null)
    }
  }, [confirmTurnCard, rewindingTurnId, turnUndo])

  const undoPreview = turnUndo?.preview
  const previewPending = !!turnUndo && !undoPreview && turnUndo.previewError === undefined
  const confirmLatest = confirmTurnCard?.isLatest && (!undoPreview ||
    undoPreview.target.userMessageIndex + 1 === undoPreview.target.userMessageCount)
  const confirmUnverifiedSources = undoPreview?.unverifiedChangeSources ?? confirmTurnCard?.checkpoint.unverifiedChangeSources ?? []
  const hasFileChanges = !turnUndo?.source.projectRoot && confirmTurnCard?.checkpoint.code.available &&
    undoPreview?.code.available && undoPreview.code.filesChanged.length > 0
  const restoreUnavailable = confirmTurnCard?.checkpoint.restoreAvailable === false || undoPreview?.restoreAvailable === false ||
    (hasFileChanges && !undoPreview?.restoreRevision)
  const confirmCanRestoreCode = hasFileChanges && !restoreUnavailable
  const confirmBodyText = confirmLatest
    ? t('chat.turnChangesLatestConfirmBody')
    : t('chat.turnChangesHistoricalConfirmBody')
  let confirmBody: ReactNode
  if (previewPending) {
    confirmBody = <p role="status">{t('chat.editMessageCheckingCheckpoints')}</p>
  } else if (turnUndo?.previewError !== undefined) {
    confirmBody = (
      <div className="space-y-2 text-sm leading-6">
        <p role="alert" className="text-[var(--color-error)]">{turnUndo.previewError}</p>
        <p>{t('chat.conversationRewindConfirmBody')}</p>
      </div>
    )
  } else if (confirmCanRestoreCode && undoPreview) {
    confirmBody = (
      <div className="space-y-2 text-sm leading-6 text-[var(--color-text-secondary)]">
        <p>{confirmBodyText}</p>
        <ul className="max-h-40 overflow-y-auto break-all font-mono text-xs">
          {undoPreview.code.filesChanged.map(path => <li key={path}>{path}</li>)}
        </ul>
        {confirmUnverifiedSources.length > 0 && (
          <p className="text-[var(--color-warning)]">
            {t('chat.turnChangesPartialCoverageConfirmBody', { sources: confirmUnverifiedSources.join(', ') })}
          </p>
        )}
      </div>
    )
  } else {
    confirmBody = !localConversationOnly && restoreUnavailable
      ? t('chat.turnChangesConversationOnlyConfirmBody')
      : t('chat.conversationRewindConfirmBody')
  }

  useEffect(() => {
    const liveKeys = new Set(renderItemKeys)
    let removed = false
    for (const key of virtualItemHeights.keys()) {
      if (!liveKeys.has(key)) {
        virtualItemHeights.delete(key)
        removed = true
      }
    }
    for (const key of virtualItemMetricCache.keys()) {
      if (!liveKeys.has(key)) {
        virtualItemMetricCache.delete(key)
      }
    }
    if (removed) setMeasuredItemsVersion((version) => version + 1)
  }, [renderItemKeys, virtualItemHeights, virtualItemMetricCache])

  useEffect(() => {
    if (!resolvedSessionId || !checkpointHistoryReady || completedTurnTargets.length === 0 || isDirectAgentSession || native) {
      setTurnChangeCards([])
      setTurnChangeLoadError(null)
      setWorkspaceChangesFallback(null)
      setIsLoadingTurnChangeCards(false)
      return
    }

    if (hasRunningBackgroundTasks) {
      setTurnChangeLoadError(null)
      setWorkspaceChangesFallback(null)
      setIsLoadingTurnChangeCards(false)
      return
    }

    if (chatState !== 'idle') {
      setTurnChangeLoadError(null)
      setWorkspaceChangesFallback(null)
      setIsLoadingTurnChangeCards(false)
      return
    }

    let cancelled = false
    const controller = new AbortController()
    setIsLoadingTurnChangeCards(true)
    setTurnChangeLoadError(null)
    setWorkspaceChangesFallback(null)

    // Keep the bounded workspace evidence even if full turn previews exceed
    // their budget. These files describe the current workspace, not a turn.
    Promise.allSettled([
      // The local phone sheet reads frozen boundaries. A live file may have
      // changed again since the turn, or have no recorded after-state at all.
      sessionsApi.getTurnCheckpoints(resolvedSessionId, { signal: controller.signal }, localConversationOnly),
      sessionsApi.getWorkspaceStatus(resolvedSessionId, controller.signal),
    ])
      .then(([checkpointResult, workspaceResult]) => {
        if (cancelled) return
        const workspaceStatus = workspaceResult.status === 'fulfilled' ? workspaceResult.value : null
        if (checkpointResult.status === 'rejected') {
          setTurnChangeCards([])
          if (isCheckpointPreviewBudgetError(checkpointResult.reason)) {
            const files = workspaceStatus?.state === 'ok' &&
              Array.isArray(workspaceStatus.changedFiles) &&
              workspaceStatus.changedFiles.every((file) => typeof file?.path === 'string' && file.path.trim().length > 0)
              ? workspaceStatus.changedFiles
              : null
            setWorkspaceChangesFallback({ sessionId: resolvedSessionId, files })
          } else {
            setTurnChangeLoadError(getApiErrorMessage(checkpointResult.reason))
          }
          return
        }
        const targetByMessageId = new Map(
          completedTurnTargets.map((target) => [target.transcriptMessageId ?? target.messageId, target] as const),
        )
        const targetByUserMessageIndex = new Map(
          completedTurnTargets.filter(target => !target.transcriptMessageId)
            .map((target) => [target.userMessageIndex, target] as const),
        )

        const checkpoints = normalizeTurnCheckpoints(checkpointResult.value)
        const lastUserMessageId = checkpoints.find(({ target }) =>
          target.userMessageIndex === target.userMessageCount - 1)?.target.targetUserMessageId
        const nextCards = checkpoints.flatMap((checkpoint) => {
          const target = targetByMessageId.get(checkpoint.target.targetUserMessageId) ??
            (localConversationOnly || sessionState?.historyWindowed ? undefined : targetByUserMessageIndex.get(checkpoint.target.userMessageIndex))
          if (!target) return []
          return [{
            target,
            checkpoint,
            lastUserMessageId,
            workDir: checkpoint.workDir ?? workspaceStatus?.workDir ?? null,
            isLatest: target.messageId === latestCompletedTurnId,
          }]
        })
        setTurnChangeCards(nextCards)
      })
      .catch((error) => {
        if (cancelled) return
        setTurnChangeCards([])
        setTurnChangeLoadError(getApiErrorMessage(error))
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingTurnChangeCards(false)
        }
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [chatState, completedTurnTargets, hasRunningBackgroundTasks, historyMutationEpoch, isDirectAgentSession, native, latestCompletedTurnId, resolvedSessionId, checkpointHistoryReady, localConversationOnly, sessionState?.historyWindowed])

  const openTurnUndo = useCallback(async (card: TurnChangeCardModel) => {
    if (!resolvedSessionId || isUndoPending() || rewindingTurnId) return
    const source = captureRewindState(resolvedSessionId, card.lastUserMessageId)
    if (!supportsTurnRewind(source.session)) {
      addToast({ type: 'warning', message: t('settings.runtime.antigravity.unsupported') })
      return
    }
    if (source.workspace !== phoneWorkspace || !turnUndoReady(source.session, source.workspace,
      hasActiveTeamWork(resolvedSessionId) || hasAnyRunningBackgroundTasks(source.session?.backgroundAgentTasks))) return
    const controller = !source.projectRoot && card.checkpoint.code.available && card.checkpoint.restoreAvailable !== false
      ? new AbortController()
      : undefined
    const request = { source, card, controller }
    pendingUndo.current = request
    setTurnUndo(request)
    try {
      // A card describes one turn. The confirmation must cover the full range
      // from the selected prompt, including changes made by later turns.
      const preview = await previewTurnRewind(resolvedSessionId, {
        checkpointTarget: card.checkpoint.target,
        expectedContent: card.target.expectedContent,
        source,
      }, controller?.signal)
      if (pendingUndo.current !== request) return
      const ready = { source, card, preview }
      pendingUndo.current = ready
      setTurnUndo(ready)
    } catch (error) {
      if (pendingUndo.current !== request) return
      if (controller && isRewindHostCurrent(source)) {
        const failed = { source, card, previewError: getApiErrorMessage(error) }
        pendingUndo.current = failed
        setTurnUndo(failed)
        return
      }
      pendingUndo.current = null
      setTurnUndo(null)
      if (isRewindHostCurrent(source)) {
        setTurnActionErrors(current => ({ ...current, [card.target.messageId]: getApiErrorMessage(error) }))
      }
    }
  }, [addToast, isUndoPending, phoneWorkspace, resolvedSessionId, rewindingTurnId, t])

  const cancelTurnUndo = () => {
    if (rewindingTurnId || pendingUndo.current !== turnUndo) return
    turnUndo?.controller?.abort()
    pendingUndo.current = null
    setTurnUndo(null)
  }

  const handleUndoCurrentTurn = useCallback(async (mode: SessionRewindMode) => {
    if (!resolvedSessionId || !turnUndo || !confirmTurnCard || previewPending || pendingUndo.current !== turnUndo ||
        activeUndoRef.current || rewindingTurnId || hasRunningBackgroundTasks || (mode === 'both' && !confirmCanRestoreCode)) return

    const { source } = turnUndo
    const target = confirmTurnCard.target
    const checkpointTarget = undoPreview?.target ?? confirmTurnCard.checkpoint.target
    pendingUndo.current = null
    const session = useChatStore.getState().sessions[resolvedSessionId]
    const prompt = session?.messages.find(message => message.id === target.messageId)
    if (!supportsTurnRewind(session) || !turnUndoReady(session, source.workspace,
        hasActiveTeamWork(resolvedSessionId) || hasAnyRunningBackgroundTasks(session?.backgroundAgentTasks)) ||
        !isCurrentRewind(resolvedSessionId, source) || !isRewindHostCurrent(source) ||
        prompt?.type !== 'user_text' || (prompt.modelContent ?? prompt.content) !== target.expectedContent ||
        (prompt.transcriptMessageId && prompt.transcriptMessageId !== checkpointTarget.targetUserMessageId)) {
      setTurnUndo(null)
      if (isRewindHostCurrent(source)) addToast({ type: 'warning', message: t('chat.rewindTargetChanged') })
      return
    }
    const draft = createUserMessageEditDraft(prompt)
    activeUndoRef.current = source
    setRewindingTurnId(target.messageId)
    setTurnActionErrors((current) => {
      if (!(target.messageId in current)) return current
      const next = { ...current }
      delete next[target.messageId]
      return next
    })

    try {
      // An explicit conversation-only choice after a failed file preview
      // must validate the original target again before sending Stop.
      const preview = undoPreview ?? await previewTurnRewind(resolvedSessionId, {
        checkpointTarget, expectedContent: target.expectedContent, source,
      })
      const result = await rewindToTurnCheckpoint(resolvedSessionId, {
        checkpointTarget: preview.target,
        expectedContent: target.expectedContent,
        previewToken: preview.previewToken,
        restoreRevision: preview.restoreRevision,
        source,
        isCurrent: () => activeUndoRef.current === source,
      }, mode)

      const refreshed = await reloadRewoundHistory(source, result.target.targetUserMessageId)
      if (!isRewindHostCurrent(source)) return
      // The receipt committed the rewind even when a newer approval blocked the reload.
      restoreUserMessageDraft(resolvedSessionId, draft, t)
      if (activeUndoRef.current === source && isRewindPanelCurrent(source)) addToast(refreshed
        ? describeRewindResult(result, mode, t)
        : { type: 'warning', message: t('chat.history.loadFailed') })
    } catch (error) {
      if (error instanceof RewindOutcomeUnknownError && error.historyReplaced && isRewindHostCurrent(source)) {
        restoreUserMessageDraft(resolvedSessionId, draft, t)
        // Removing the first prompt can unmount this list during readback.
        if (isRewindPanelCurrent(source)) {
          addToast({ type: 'warning', message: t('chat.rewindStale') })
        }
        return
      }
      if (activeUndoRef.current !== source || !isRewindPanelCurrent(source) || !isRewindHostCurrent(source)) return
      setTurnActionErrors((current) => ({
        ...current,
        [target.messageId]: getApiErrorMessage(error),
      }))
    } finally {
      if (activeUndoRef.current === source) {
        activeUndoRef.current = null
        setTurnUndo(current => current === turnUndo ? null : current)
        setRewindingTurnId(null)
      }
    }
  }, [
    addToast,
    confirmCanRestoreCode,
    confirmTurnCard,
    previewPending,
    hasRunningBackgroundTasks,
    resolvedSessionId,
    rewindingTurnId,
    t,
    turnUndo,
    undoPreview,
  ])

  // Rolling the conversation back never depends on the checkpoint, so it stays
  // on offer even when restoring the files is impossible — that is the only
  // action left in that case, and losing it entirely was the whole complaint.
  const confirmActions: ActionDialogAction[] = [
    {
      label: t('common.cancel'),
      onClick: cancelTurnUndo,
      variant: 'secondary',
    },
    {
      label: t('chat.turnChangesUndoConversationOnly'),
      onClick: () => { void handleUndoCurrentTurn('conversation') },
      disabled: previewPending,
      variant: confirmCanRestoreCode ? 'secondary' : 'danger',
      loading: Boolean(rewindingTurnId),
    },
    ...(confirmCanRestoreCode
      ? [{
          label: confirmLatest
            ? t('chat.turnChangesLatestConfirmUndo')
            : t('chat.turnChangesHistoricalConfirmUndo'),
          onClick: () => { void handleUndoCurrentTurn('both') },
          variant: 'danger' as const,
          loading: Boolean(rewindingTurnId),
        }]
      : []),
  ]

  const handleBranchMessage = useCallback(async (target: BranchableMessageTarget) => {
    if (!resolvedSessionId || branchingMessageId || hasActiveTeamWork(resolvedSessionId) ||
        !supportsTranscriptBranch(useChatStore.getState().sessions[resolvedSessionId])) return
    const isCurrentVisit = captureBranchTabVisit(resolvedSessionId)
    if (!isCurrentVisit) return

    const branch = { messageId: target.uiMessageId, isCurrentVisit }
    setPendingBranch(branch)
    let forkId: string | undefined
    try {
      const result = await branchSession(resolvedSessionId, target.transcriptMessageId)
      if (!isCurrentVisit()) return
      forkId = result.sessionId
      const title = result.title.trim() || t('sidebar.newSession')
      useTabStore.getState().openTab(forkId, title)
      useChatStore.getState().connectToSession(forkId)
      addToast({
        type: 'success',
        message: t('chat.branchSuccess', { title }),
      })
    } catch (error) {
      // Connecting can fail after opening the new tab.
      if (!isCurrentVisit() && useTabStore.getState().activeTabId !== forkId) return
      addToast({
        type: 'error',
        message: t('chat.branchError', { detail: getApiErrorMessage(error) }),
      })
    } finally {
      setPendingBranch(current => current === branch ? null : current)
    }
  }, [addToast, branchSession, branchingMessageId, resolvedSessionId, t])

  // Pre-compute per-message branchAction + toolResult lookups so MessageBlock's
  // memo barrier is not broken by inline object literals on every render.
  const branchActionByMessageId = useMemo(() => {
    if (branchableMessageTargets.size === 0) {
      return new Map<string, { label: string; loading: boolean; onBranch: () => void }>()
    }
    const result = new Map<string, { label: string; loading: boolean; onBranch: () => void }>()
    const label = t('chat.branchFromHere')
    for (const [uiMessageId, target] of branchableMessageTargets) {
      result.set(uiMessageId, {
        label,
        loading: branchingMessageId === target.uiMessageId,
        onBranch: () => { void handleBranchMessage(target) },
      })
    }
    return result
  }, [branchableMessageTargets, branchingMessageId, handleBranchMessage, t])

  const completedTurnMessageIds = useMemo(
    () => new Set(completedTurnTargets.map((target) => target.messageId)),
    [completedTurnTargets],
  )
  const unansweredTurnTargets = useMemo(
    () => getUnansweredTurnTargets(deferredMessages),
    [deferredMessages],
  )
  const checkpointPreviewOverBudget = workspaceChangesFallback !== null &&
    workspaceChangesFallback.sessionId === resolvedSessionId
  // Past the preview budget the server lists no checkpoints at all, but one
  // rewind still resolves a prompt by its transcript id, so those prompts stay
  // editable. This mode tells the user file undo is unavailable, so the edit
  // rolls back the conversation only.
  const completedEditCards = useMemo<EditableTurnCard[]>(
    () => checkpointPreviewOverBudget
      ? completedTurnTargets.flatMap((target) => target.transcriptMessageId
        ? [{
            target: { messageId: target.messageId, expectedContent: target.expectedContent },
            checkpoint: {
              target: { targetUserMessageId: target.transcriptMessageId, userMessageIndex: target.userMessageIndex },
            },
            conversationOnly: true,
          }]
        : [])
      : visibleTurnChangeCards,
    [checkpointPreviewOverBudget, completedTurnTargets, visibleTurnChangeCards],
  )
  // Check the live row even when the deferred timeline still shows a local prompt.
  const lastUnanswered = unansweredTurnTargets.at(-1)
  const canReplaceLatest = lastUnanswered?.latest && lastUnanswered.target.awaitingReplay &&
    canReplaceUnconfirmedUserMessage(
      messages.findLast(row => row.id === lastUnanswered.target.messageId),
      sessionState?.pendingCliInputs,
    )
  const unansweredEditCards = useMemo<EditableTurnCard[]>(
    () => unansweredTurnTargets.flatMap<EditableTurnCard>(({ target, latest }) => {
      if (latest && turnInProgress) return []
      const cardTarget = { messageId: target.messageId, expectedContent: target.expectedContent }
      if (target.transcriptMessageId) {
        return [{
          target: cardTarget,
          checkpoint: {
            target: { targetUserMessageId: target.transcriptMessageId, userMessageIndex: target.userMessageIndex },
          },
          conversationOnly: true,
        }]
      }
      // A WebView may have handed this frame to the phone before a connection gap.
      if (phoneWorkspace || !latest || !canReplaceLatest) return []
      return [{ target: cardTarget, unconfirmed: true as const }]
    }),
    [canReplaceLatest, phoneWorkspace, turnInProgress, unansweredTurnTargets],
  )
  const editTurnCards = useMemo(
    () => unansweredEditCards.length === 0 ? completedEditCards : [...completedEditCards, ...unansweredEditCards],
    [completedEditCards, unansweredEditCards],
  )
  const editBlockedReason = turnInProgress || sessionState?.cliRunState === 'running'
    ? t('chat.editMessageWaitForTurn')
    : hasRunningBackgroundTasks || teamBusy
      ? t('chat.editMessageWaitForBackgroundTasks')
      : null
  const editPendingReason = !checkpointHistoryReady || isLoadingTurnChangeCards
    ? t('chat.editMessageCheckingCheckpoints')
    : turnChangeLoadError !== null
      ? t('chat.editMessageCheckpointsUnavailable')
      : null

  const { editActionByMessageId, dialog: editResendDialog, isEditPending, leaveEditPanel } = useUserMessageEditResend({
    sessionId: resolvedSessionId,
    messages,
    turnCards: editTurnCards,
    completedMessageIds: completedTurnMessageIds,
    blockedReason: editBlockedReason,
    pendingReason: editPendingReason,
    disabled: !canRewind || isDirectAgentSession || isSideChatSession || Boolean(turnUndo),
    isUndoPending,
    rewindingTurnId,
    setRewindingTurnId,
    t,
  })

  useLayoutEffect(() => {
    // ContentRouter retains this list behind other pages. Observe the transition
    // so a same-tick return cannot revive an earlier confirmation.
    const leavePanel = () => {
      if (isEditPending()) leaveEditPanel()
      if (!isUndoPending()) return
      pendingUndo.current?.controller?.abort()
      pendingUndo.current = null
      if (activeUndoRef.current) activeUndoRef.current.panelLeft = true
      setTurnUndo(null)
    }
    const unsubscribeTab = useTabStore.subscribe((state, previous) => {
      if (state.activeTabId !== previous.activeTabId) leavePanel()
    })
    const unsubscribeTrajectory = !mobileLayout && resolvedSessionId
      ? useTrajectoryViewStore.subscribe((state, previous) => {
          if (state.modes[resolvedSessionId] === 'trajectory' && previous.modes[resolvedSessionId] !== 'trajectory') leavePanel()
        })
      : undefined
    return () => {
      unsubscribeTab()
      unsubscribeTrajectory?.()
    }
  }, [isEditPending, isUndoPending, leaveEditPanel, mobileLayout, resolvedSessionId])

  const handleNavigateToConversationItem = useCallback((
    item: ConversationNavigationItem,
    options: Omit<ChatRenderTarget, 'index'> & Pick<ChatNavigationTarget, 'permission'> = {},
  ) => {
    const container = scrollContainerRef.current
    const targetIsCurrent = () => lastSessionIdRef.current === resolvedSessionId && matchesNavigationPermission(
      resolvedSessionId ? useChatStore.getState().sessions[resolvedSessionId] : undefined, options.permission,
    )
    if (!container || !targetIsCurrent()) return

    const viewportHeight = container.clientHeight || virtualViewport.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
    restoringScrollAnchorRef.current = null
    userScrollIntentUntilRef.current = 0
    setProgrammaticNavigationItemId(item.id)
    const highlight = { sessionId: resolvedSessionId, itemKey: item.renderItemKey, ...options }
    setNavigationHighlight(highlight)

    const scheduleHighlightClear = () => {
      if (navigationHighlightTimerRef.current !== null) {
        window.clearTimeout(navigationHighlightTimerRef.current)
      }
      navigationHighlightTimerRef.current = window.setTimeout(() => {
        setNavigationHighlight((current) => current === highlight ? null : current)
        navigationHighlightTimerRef.current = null
      }, 1400)
    }

    const targetScrollTop = getConversationNavigationTargetScrollTop(
      item,
      virtualTranscriptWindow.offsets,
      viewportHeight,
      virtualTranscriptWindow.totalHeight,
    )
    const prefersReducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const isNearby = Math.abs(container.scrollTop - targetScrollTop) <= viewportHeight * 1.25

    shouldAutoScrollRef.current = false
    setIsAwayFromLatest(true)
    ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
    ignoreProgrammaticScrollTopRef.current = targetScrollTop

    if (isNearby && !prefersReducedMotion && typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetScrollTop, behavior: 'smooth' })
    } else {
      setScrollTopWithoutLayoutRead(container, targetScrollTop)
    }
    setVirtualViewport({ scrollTop: targetScrollTop, viewportHeight })

    const alignTarget = (retriesLeft: number) => {
      const itemNode = Array.from(
        scrollContentRef.current?.querySelectorAll<HTMLElement>('[data-chat-render-item-key]') ?? [],
      ).find((node) => node.dataset.chatRenderItemKey === item.renderItemKey)
      // Align the call itself, not the top of a group that may be thousands of
      // rows tall. The group opens in the render this navigation triggered, so
      // give it one more frame if the row is not in the DOM yet.
      const toolNode = options.toolUseId && itemNode
        ? Array.from(itemNode.querySelectorAll<HTMLElement>('[data-tool-use-id]'))
          .find((node) => node.dataset.toolUseId === options.toolUseId && (
            !options.toolMessageId || node.closest<HTMLElement>('[data-chat-anchor-id]')?.dataset.chatAnchorId === options.toolMessageId
          ))
        : undefined
      if (options.toolUseId && itemNode && !toolNode && retriesLeft > 0) {
        requestAnimationFrame(() => alignTarget(retriesLeft - 1))
        return
      }
      const targetNode = toolNode ?? itemNode

      if (targetNode && targetIsCurrent()) {
        const targetRect = targetNode.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        if (targetRect.height > 0) {
          const correction = targetRect.top - containerRect.top - viewportHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO
          if (Math.abs(correction) >= 1) {
            setScrollTopWithoutLayoutRead(container, container.scrollTop + correction)
            syncVirtualViewportFromContainer(container)
          }
        }
      }

      scheduleHighlightClear()
    }
    requestAnimationFrame(() => alignTarget(1))
  }, [
    resolvedSessionId,
    syncVirtualViewportFromContainer,
    virtualTranscriptWindow.offsets,
    virtualTranscriptWindow.totalHeight,
    virtualViewport.viewportHeight,
  ])

  const navigateToConversationFindMatch = useCallback((match: ConversationFindMatch) => {
    const container = scrollContainerRef.current
    if (!container) return

    const viewportHeight = container.clientHeight || virtualViewport.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
    const targetOffset = virtualTranscriptWindow.offsets[match.renderIndex] ?? virtualTranscriptWindow.totalHeight
    const targetScrollTop = clampNumber(
      targetOffset - viewportHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO,
      0,
      Math.max(0, virtualTranscriptWindow.totalHeight - viewportHeight),
    )

    restoringScrollAnchorRef.current = null
    setActiveConversationFindMatch(match)
    shouldAutoScrollRef.current = false
    setIsAwayFromLatest(true)
    ignoreProgrammaticScrollUntilRef.current = performance.now() + 250
    ignoreProgrammaticScrollTopRef.current = targetScrollTop
    setScrollTopWithoutLayoutRead(container, targetScrollTop)
    setVirtualViewport({ scrollTop: targetScrollTop, viewportHeight })
  }, [virtualTranscriptWindow.offsets, virtualTranscriptWindow.totalHeight, virtualViewport.viewportHeight])
  const navigateToConversationFindMatchRef = useRef(navigateToConversationFindMatch)
  navigateToConversationFindMatchRef.current = navigateToConversationFindMatch
  const conversationFindRenderItemsRef = useRef(renderItems)
  conversationFindRenderItemsRef.current = renderItems
  const conversationFindStreamingTextRef = useRef(streamingText)
  conversationFindStreamingTextRef.current = streamingText
  const conversationFindControllerRef = useRef<ConversationFindController | null>(null)

  // "Locate in chat" from the trajectory view. The request arrives together
  // with the switch back to chat, so wait two frames for the list to have real
  // dimensions again before measuring offsets.
  const trajectoryNav = useTrajectoryViewStore((state) => (
    state.nav?.to === 'chat' && state.nav.sessionId === resolvedSessionId ? state.nav : null
  ))
  const consumeTrajectoryNav = useTrajectoryViewStore((state) => state.consumeNav)
  const handleNavigateToConversationItemRef = useRef(handleNavigateToConversationItem)
  handleNavigateToConversationItemRef.current = handleNavigateToConversationItem
  useEffect(() => {
    if (trajectoryNav?.to !== 'chat') return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        consumeTrajectoryNav(trajectoryNav.nonce)
        const items = conversationFindRenderItemsRef.current
        const { index, toolUseId, toolMessageId } = findChatRenderTarget(items, trajectoryNav.target)
        if (index < 0) return
        const key = getRenderItemKey(items[index]!)
        handleNavigateToConversationItemRef.current(
          { id: key, renderItemKey: key, renderIndex: index, turnNumber: 0, preview: '', attachmentCount: 0 },
          { toolUseId, toolMessageId, permission: trajectoryNav.target.permission },
        )
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [consumeTrajectoryNav, trajectoryNav])

  useEffect(() => {
    if (!resolvedSessionId || resolvedSessionId !== activeTabId) return

    const controller: ConversationFindController = {
      search(query, preferredIndex = 0) {
        const matches = findConversationMatches(
          conversationFindRenderItemsRef.current,
          conversationFindStreamingTextRef.current,
          query,
        )
        conversationFindMatchesRef.current = matches
        const selectedMatch = matches[Math.min(preferredIndex, Math.max(0, matches.length - 1))]
        if (selectedMatch) {
          navigateToConversationFindMatchRef.current(selectedMatch)
        } else {
          setActiveConversationFindMatch(null)
          clearConversationFindHighlights()
        }
        return matches.length
      },
      navigate(index) {
        const match = conversationFindMatchesRef.current[index]
        if (match) navigateToConversationFindMatchRef.current(match)
      },
      clear() {
        conversationFindMatchesRef.current = []
        setActiveConversationFindMatch(null)
        clearConversationFindHighlights()
      },
    }
    conversationFindControllerRef.current = controller
    const unregister = registerConversationFindController(controller)
    return () => {
      if (conversationFindControllerRef.current === controller) {
        conversationFindControllerRef.current = null
      }
      unregister()
    }
  }, [activeTabId, resolvedSessionId])

  useEffect(() => {
    const controller = conversationFindControllerRef.current
    if (!controller) return
    const notify = () => {
      conversationFindRefreshTimerRef.current = null
      conversationFindLastRefreshAtRef.current = performance.now()
      notifyConversationFindContentChanged(controller)
    }
    if (conversationFindRefreshTimerRef.current !== null) return
    const remainingDelay = CONVERSATION_FIND_CONTENT_REFRESH_MS -
      (performance.now() - conversationFindLastRefreshAtRef.current)
    if (remainingDelay <= 0) {
      notify()
      return
    }
    conversationFindRefreshTimerRef.current = window.setTimeout(notify, remainingDelay)
  }, [renderItems, streamingText])

  useLayoutEffect(() => {
    if (!activeConversationFindMatch) {
      clearConversationFindHighlights()
      return
    }

    const root = scrollContentRef.current
    if (!root) return
    paintConversationFindHighlights(root, activeConversationFindMatch)
  }, [activeConversationFindMatch, virtualTranscriptWindow.items])

  const restoreWorkspaceOrigin = useCallback((origin: WorkspaceOrigin, attempt = 0) => {
    const container = scrollContainerRef.current
    const content = scrollContentRef.current
    if (!container || !content || !resolvedSessionId) return
    restoringScrollAnchorRef.current = null

    const renderItem = [...content.querySelectorAll<HTMLElement>('[data-chat-render-item-key]')]
      .find((node) => node.dataset.chatRenderItemKey === origin.sourceTurnKey)
    const opener = renderItem
      ? [...renderItem.querySelectorAll<HTMLElement>('[id]')]
          .find((node) => node.id === origin.sourceElementId)
          ?? (origin.sourceElementId.startsWith('turn-change-opener-')
            ? renderItem.querySelector<HTMLElement>('[data-turn-change-disclosure="true"]')
            : null)
      : null

    if (renderItem && opener) {
      if (!isRenderItemFullyVisibleInChatScroller(renderItem)) {
        renderItem.scrollIntoView({ block: 'nearest' })
      }
      opener.focus({ preventScroll: true })
      useWorkspaceStore.getState().setOrigin(resolvedSessionId, null)
      workspaceOriginRestoreFrameRef.current = null
      return
    }

    const renderIndex = renderItemKeys.indexOf(origin.sourceTurnKey)
    if (!renderItem && renderIndex >= 0) {
      const viewportHeight = container.clientHeight || virtualViewport.viewportHeight || VIRTUAL_DEFAULT_VIEWPORT_HEIGHT
      const targetScrollTop = clampNumber(
        (virtualTranscriptWindow.offsets[renderIndex] ?? 0) - viewportHeight * CONVERSATION_NAVIGATION_READING_ANCHOR_RATIO,
        0,
        Math.max(0, virtualTranscriptWindow.totalHeight - viewportHeight),
      )
      shouldAutoScrollRef.current = false
      setScrollTopWithoutLayoutRead(container, targetScrollTop)
      setVirtualViewport({ scrollTop: targetScrollTop, viewportHeight })
    }

    if (attempt >= 7 || renderIndex < 0) {
      useWorkspaceStore.getState().setOrigin(resolvedSessionId, null)
      workspaceOriginRestoreFrameRef.current = null
      return
    }

    workspaceOriginRestoreFrameRef.current = requestAnimationFrame(() => {
      restoreWorkspaceOrigin(origin, attempt + 1)
    })
  }, [
    renderItemKeys,
    resolvedSessionId,
    virtualTranscriptWindow.offsets,
    virtualTranscriptWindow.totalHeight,
    virtualViewport.viewportHeight,
  ])

  useEffect(() => {
    if (workspaceOriginSessionRef.current !== resolvedSessionId) {
      workspaceOriginSessionRef.current = resolvedSessionId
      if (workspaceOriginRestoreFrameRef.current !== null) {
        cancelAnimationFrame(workspaceOriginRestoreFrameRef.current)
        workspaceOriginRestoreFrameRef.current = null
      }
    }
    if (isWorkspacePanelOpen) {
      if (workspaceOriginRestoreFrameRef.current !== null) {
        cancelAnimationFrame(workspaceOriginRestoreFrameRef.current)
        workspaceOriginRestoreFrameRef.current = null
      }
      return
    }
    if (!workspacePanelOrigin || workspaceOriginRestoreFrameRef.current !== null) return

    workspaceOriginRestoreFrameRef.current = requestAnimationFrame(() => {
      workspaceOriginRestoreFrameRef.current = null
      restoreWorkspaceOrigin(workspacePanelOrigin)
    })
  }, [isWorkspacePanelOpen, resolvedSessionId, restoreWorkspaceOrigin, workspacePanelOrigin])


  /** Only the item a jump landed on hears about it, so other memoized items keep their props. */
  const navigationToolUseIdFor = (item: RenderItem): string | undefined => (
    highlightedNavigationItemKey === getRenderItemKey(item)
      ? navigationHighlight?.toolUseId
      : undefined
  )

  const renderTranscriptItem = (item: RenderItem, index: number) => {
    const cardsForItem = turnCardsByRenderIndex.get(index) ?? []

    return (
      <>
        <RenderItemBoundary>
          {item.kind === 'tool_group' ? (
            <ToolCallGroup
              sessionId={resolvedSessionId}
              onOpenAgentRun={onOpenAgentRun}
              resolveAgentActivityTarget={resolveAgentActivityTarget}
              toolCalls={item.toolCalls}
              steps={item.steps}
              resultMap={toolResultMap}
              childToolCallsByParent={childToolCallsByParent}
              agentTaskNotifications={agentTaskNotifications}
              agentTaskStatuses={agentTaskStatuses}
              activeThinkingId={activeThinkingId}
              isStreaming={
                chatState === 'tool_executing' &&
                item.toolCalls.some((tool) => !toolResultForCall(tool, toolResultMap))
              }
              // Only the tail of a live turn can still grow. Everything above it
              // is finished, whatever any individual tool's state looks like this
              // instant — which is why this, and not `isStreaming`, decides
              // whether a run stands open.
              isLive={chatState !== 'idle' && index === renderItems.length - 1 && !hasTrailingStreamingItem}
              disclosureKey={resolvedSessionId ? groupMountKeys.keys.get(item.id) : undefined}
              revealToolUseId={navigationToolUseIdFor(item)}
              revealToolMessageId={highlightedNavigationItemKey === getRenderItemKey(item) ? navigationHighlight?.toolMessageId : undefined}
              activityPresentation={mobileLayout ? 'sheet' : 'inline'}
            />
          ) : item.kind === 'team_card' ? (
            resolvedSessionId ? (() => {
              const check = item === teamMatch?.card ? teamCardCheck : undefined
              const cardSnapshot = item === teamMatch?.card && !check ? teamSnapshot : undefined
              const fallbackPhase = item.endedAt !== undefined || teamTaskWindows.some((window) => (
                item.startedAt >= window.startedAt &&
                window.endedAt !== undefined &&
                item.startedAt <= window.endedAt
              )) ? 'completed' : 'forming'
              // An ended team's tasks say how it ended. Without its record, a
              // team its lead deleted is taken as done, and one the host
              // removed (a cancelled or ended plan) only as ended.
              const ended = cardSnapshot ? endedPhase(cardSnapshot) : item.deletedByLead ? 'completed' : 'ended'
              return (
              <AgentTeamsInlineCard
                snapshot={cardSnapshot}
                teamName={item.teamName}
                reportCheck={check}
                fallbackPhase={check === 'unconfirmed' ? 'ended' : fallbackPhase}
                phaseOverride={item.endedAt !== undefined
                  ? ended
                  : cardSnapshot && !cardSnapshot.deletedAt && cardSnapshot.team.name === interruptedTeamName ? 'interrupted' : undefined}
                onOpen={cardSnapshot
                  ? () => openTeamWorkbench(resolvedSessionId, cardSnapshot.team)
                  : undefined}
              >
                <TeamCoordinationAudit toolCalls={item.coordinationToolCalls} />
              </AgentTeamsInlineCard>
              )
            })() : null
          ) : (
            <MessageBlock
              sessionId={resolvedSessionId}
              message={item.message}
              team={memberSessionTeam ?? undefined}
              activeThinkingId={activeThinkingId}
              agentTaskNotifications={agentTaskNotifications}
              toolResult={
                item.message.type === 'tool_use' && !item.skipToolResult
                  ? toolResultForCall(item.message, toolResultMap) ?? null
                  : null
              }
              branchAction={branchActionByMessageId.get(item.message.id)}
              editAction={editActionByMessageId.get(item.message.id)}
              turnChangedFiles={changedFilesByRenderIndex.get(index)?.changedFiles}
              turnOutputEvidence={changedFilesByRenderIndex.get(index) ?? (turnEvidenceUnavailable ? UNKNOWN_TURN_OUTPUT_EVIDENCE : undefined)}
              isTurnOutputOwner={turnOutputOwnerIndexes.has(index)}
              turnCompletion={turnCompletionByMessageId.get(item.message.id)}
              supersededAskUserQuestionIds={supersededAskUserQuestionIds}
              decisionsInComposer={decisionsInComposer}
              navigationHighlighted={
                item.message.type === 'tool_use' &&
                navigationToolUseIdFor(item) === item.message.toolUseId
              }
            />
          )}
        </RenderItemBoundary>


        {resolvedSessionId && cardsForItem.map((card) => {
          const error = turnActionErrors[card.target.messageId] ?? null
          const isUndoing = rewindingTurnId === card.target.messageId
          const canUndo = canOpenUndo && !rewindingTurnId && (!localConversationOnly || !!card.target.expectedContent.trim())
          const openUndoDialog = canUndo || isUndoing ? () => {
            if (!isEditPending()) void openTurnUndo(card)
          } : undefined
          // An incomplete frozen comparison can still list readable files.
          // The local phone only offers conversation rollback in either case.
          const hasRecordedFiles = (localConversationOnly || !canRewind) && card.checkpoint.code.filesChanged.length > 0
          if (!card.checkpoint.code.available && !hasRecordedFiles) {
            if (!openUndoDialog) return null
            return (
              <div
                key={`conversation-rewind-${card.target.messageId}`}
                className="mt-1 flex flex-wrap items-center gap-2 px-1"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  loading={isUndoing}
                  onClick={openUndoDialog}
                  icon={<Undo2 size={13} strokeWidth={2} aria-hidden="true" />}
                >
                  {t('chat.conversationRewindAction')}
                </Button>
                {error ? (
                  <span role="alert" className="text-xs text-[var(--color-error)]">
                    {error}
                  </span>
                ) : null}
              </div>
            )
          }
          return (
            <CurrentTurnChangeCard
              key={`turn-change-${card.target.messageId}`}
              sessionId={resolvedSessionId}
              expanded={expandedChangeCards[`${resolvedSessionId}:${card.target.messageId}`] ?? false}
              onExpandedChange={(expanded) => setExpandedChangeCards((current) => ({
                ...current,
                [`${resolvedSessionId}:${card.target.messageId}`]: expanded,
              }))}
              checkpoint={card.checkpoint}
              workDir={card.workDir}
              error={error}
              isUndoing={isUndoing}
              isLatest={card.isLatest}
              onUndo={openUndoDialog}
            />
          )
        })}
      </>
    )
  }

  return (
    <ScrollSnapshotBoundary sessionId={resolvedSessionId} onLeave={() => {
      const container = scrollContainerRef.current
      if (resolvedSessionId && container && container.clientHeight > 0) {
        rememberSessionScroll(resolvedSessionId, container, shouldAutoScrollRef.current)
      }
    }}>
    <ConversationImageGalleryContext.Provider
      value={getConversationImages}
    >
    <div ref={messageListRef} data-testid="message-list" className="relative min-h-0 flex-1">
      <div
        ref={scrollContainerRef}
        onScroll={updateAutoScrollState}
        onClickCapture={handleDisclosureToggle}
        onWheel={handleWheelScrollIntent}
        onPointerDown={markUserScrollIntent}
        onTouchStart={markUserScrollIntent}
        onFocusCapture={markUserScrollIntent}
        onKeyDown={handleKeyDownScrollIntent}
        className={`${CHAT_SCROLL_AREA_CLASS} h-full overflow-y-auto ${chatScrollPaddingClass}`}
      >
        <div
          // A malformed/replayed history can contain duplicate row identities.
          // React can leave those rows outside its tracked child list; replace
          // the transcript as a unit on session changes so none can follow the
          // user into another session. Keep the scroller outside this boundary
          // so its outgoing scroll snapshot is still captured before the swap.
          key={resolvedSessionId}
          ref={scrollContentRef}
          // The reading measure holds whether or not a right-hand panel is
          // open — `compact` only tightens padding. Dropping to `max-w-full`
          // was what made the transcript lose its centred structure the moment
          // the agent-teams workbench appeared.
          className="mx-auto max-w-[var(--chat-content-max-width)]"
        >
          {!rewindRetry && sessionState?.historyWindowed && sessionState?.historyPage?.nextCursor ? (
            // The server's byte budget cut history short; this is the only
            // remaining pagination seam, and it is user-driven.
            <div className="flex items-center justify-center gap-2 py-2 text-xs text-[var(--color-text-tertiary)]">
              {sessionState.historyPageLoading ? (
                <div className="flex items-center gap-2" role="status">
                  <Spinner size={12} />
                  {t('chat.history.loading')}
                </div>
              ) : sessionState.historyError ? (
                <>
                  <span role="alert" className="text-[var(--color-text-secondary)]">{t('chat.history.loadFailed')}</span>
                  <Button variant="ghost" size="xs" onClick={() => resolvedSessionId && void loadOlderHistory(resolvedSessionId)}>{t('chat.history.retry')}</Button>
                </>
              ) : (
                <Button variant="ghost" size="xs" onClick={() => resolvedSessionId && void loadOlderHistory(resolvedSessionId)}>{t('chat.history.loadMore')}</Button>
              )}
            </div>
          ) : null}
          {virtualTranscriptWindow.enabled ? (
            <VirtualSpacer height={virtualTranscriptWindow.beforeHeight} position="top" />
          ) : null}

          {virtualTranscriptWindow.items.map(({ item, index }) => {
            const itemKey = getRenderItemKey(item)
            const mountKey = groupMountKeys.keys.get(itemKey) ?? itemKey
            const transcript = renderTranscriptItem(item, index)
            const messageId = item.kind === 'message' && item.message.type === 'user_text'
              ? item.message.transcriptMessageId : undefined
            const replays = messageId && sessionState?.browserActivities?.filter(activity =>
              activity.messageId === messageId && activity.state === 'closed')
            const content = replays && replays.length ? (
              <>
                {transcript}
                {replays.map(activity => (
                  <BrowserActivityCard key={activity.runId + ':' + activity.tabId} activity={activity} />
                ))}
              </>
            ) : transcript
            const railPosition = turnRailPositions[index] ?? 'none'
            // The prompt editor opens its slash and @ menus upward, past the
            // row's own box; paint containment would cut them off.
            const paintContained = !(item.kind === 'message' && editActionByMessageId.get(item.message.id)?.editing)

            return (
              <TranscriptRow
                key={mountKey}
                itemKey={itemKey}
                onHeightChange={virtualized ? handleVirtualItemHeightChange : undefined}
                paintContained={!virtualized && paintContained}
                highlighted={highlightedNavigationItemKey === itemKey}
                railPosition={railPosition}
              >
                {content}
              </TranscriptRow>
            )
          })}

          {virtualTranscriptWindow.enabled ? (
            <VirtualSpacer height={virtualTranscriptWindow.afterHeight} position="bottom" />
          ) : null}

          {sessionState?.browserActivities?.map(activity => {
            if (activity.state === 'closed') return null
            const target = conversationNavigationItems.find(entry => {
              const item = renderItems[entry.renderIndex]
              return item?.kind === 'message' && item.message.type === 'user_text' &&
                item.message.transcriptMessageId === activity.messageId
            })
            return <BrowserActivityCard key={activity.runId + ':' + activity.tabId} activity={activity}
              liveRunId={sessionState.connectionState === 'connected' ? activity.runId : undefined}
              onShowMessage={target ? () => handleNavigateToConversationItem(target) : undefined} />
          })}

          {streamingText.trim() && (
            <div
              data-chat-render-item-key={STREAMING_ASSISTANT_NAVIGATION_KEY}
              data-turn-rail={streamingRailPosition}
              className={turnRailClass(streamingRailPosition)}
            >
              <AssistantMessage content={streamingText} isStreaming={chatState === 'streaming'} />
            </div>
          )}

          {chatState === 'compacting' && !hasCompactingDivider && (
            <CompactStatusDivider state="compacting" />
          )}

          {/* Show StreamingIndicator when:
              - tool_executing: background work is running
              - thinking but no active ThinkingBlock yet: the gap between
                sending a message and receiving the first thinking delta
              The live status stays in the transcript, next to the output it is
              describing — it is part of the conversation, not composer chrome. */}
          {showsTurnStatusLine && (
            // On the rail, so the lit line runs all the way down to the status
            // it explains — except while preparing a turn, when no transcript
            // item exists yet and the status has to stand on its own.
            <div className={renderItems.length === 0 ? undefined : turnRailClass('end')}>
              <StreamingIndicator sessionId={resolvedSessionId} />
            </div>
          )}

          {rewindRetry && resolvedSessionId && isRewindHostCurrent(rewindRetry.host) && (
            <div className="flex flex-wrap items-center justify-center gap-2 py-2 text-sm text-[var(--color-text-secondary)]">
              <span role="alert">{t('chat.history.loadFailed')}</span>
              <Button
                variant="secondary"
                size="sm"
                loading={sessionState?.historyStatus === 'loading'}
                disabled={chatState !== 'idle' || !turnUndoReady(sessionState, phoneWorkspace, teamBusy || hasRunningBackgroundTasks)}
                onClick={() => retryRewoundHistory(resolvedSessionId, rewindRetry)}
              >
                {t('chat.history.retry')}
              </Button>
            </div>
          )}

          {!isLoadingTurnChangeCards && visibleTurnChangeCards.length === 0 && turnChangeLoadError && (
            <div className="mx-auto mb-5 w-full max-w-[var(--chat-content-max-width)] rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3.5 py-2.5 text-xs text-[var(--color-on-error-container)]">
              {turnChangeLoadError}
            </div>
          )}

          {!isLoadingTurnChangeCards && chatState === 'idle' && !hasRunningBackgroundTasks &&
            workspaceChangesFallback?.sessionId === resolvedSessionId ? (
              <WorkspaceChangesFallback
                key={workspaceChangesFallback.sessionId}
                sessionId={workspaceChangesFallback.sessionId}
                files={workspaceChangesFallback.files}
              />
            ) : null}

          <div />
        </div>
      </div>

      {showConversationNavigator ? (
        <ConversationNavigator
          mode={conversationNavigationMode}
          items={conversationNavigationItems}
          activeItemId={visibleConversationNavigationItemId}
          onNavigate={handleNavigateToConversationItem}
        />
      ) : null}

      {isAwayFromLatest && (
        <Button
          variant="secondary"
          size="md"
          onClick={handleJumpToLatest}
          title={t('chat.jumpToLatest')}
          aria-label={t('chat.jumpToLatest')}
          // `glass-panel` is unlayered CSS, so it wins over the variant's
          // layered background/border utilities without a tailwind-merge.
          className="glass-panel absolute bottom-4 right-5 z-20 rounded-full text-[13px] font-medium hover:-translate-y-px motion-reduce:hover:translate-y-0"
          icon={<ArrowDown size={15} aria-hidden="true" />}
        >
          {t('chat.jumpToLatest')}
        </Button>
      )}

      <ActionDialog
        open={Boolean(confirmTurnCard)}
        onClose={cancelTurnUndo}
        title={confirmLatest
          ? t('chat.turnChangesLatestConfirmTitle')
          : t('chat.turnChangesHistoricalConfirmTitle')}
        body={confirmBody}
        actions={confirmActions}
        width={520}
        loading={Boolean(rewindingTurnId)}
      />
      <ActionDialog
        open={editResendDialog.open}
        onClose={editResendDialog.onClose}
        title={editResendDialog.title}
        body={editResendDialog.body}
        actions={editResendDialog.actions}
        width={520}
        loading={editResendDialog.loading}
      />
    </div>
    </ConversationImageGalleryContext.Provider>
    </ScrollSnapshotBoundary>
  )
}

export const MessageBlock = memo(function MessageBlock({
  sessionId,
  message,
  team,
  activeThinkingId,
  agentTaskNotifications,
  toolResult,
  branchAction,
  editAction,
  turnChangedFiles,
  turnOutputEvidence,
  isTurnOutputOwner,
  turnCompletion,
  supersededAskUserQuestionIds,
  decisionsInComposer = false,
  navigationHighlighted = false,
}: {
  sessionId?: string | null
  message: UIMessage
  team?: TeamDetail
  activeThinkingId: string | null
  agentTaskNotifications: Record<string, AgentTaskNotification>
  toolResult?: { content: unknown; isError: boolean } | null
  branchAction?: {
    label: string
    loading?: boolean
    onBranch: () => void
  }
  editAction?: UserMessageEditAction
  turnChangedFiles?: string[]
  turnOutputEvidence?: TurnOutputEvidence
  isTurnOutputOwner?: boolean
  turnCompletion?: TurnCompletion
  supersededAskUserQuestionIds?: ReadonlySet<string>
  decisionsInComposer?: boolean
  /** A "locate in chat" jump landed on this tool call. */
  navigationHighlighted?: boolean
}) {
  const t = useTranslation()
  const teammateVisual = message.type === 'user_text' && message.teammateFrom && team
    ? (() => {
        const { member, isLead } = resolveTeamMemberIdentity(team, message.teammateFrom)
        const avatarKey = getMemberAvatarKey(member, isLead)
        const memberIndex = Math.max(0, team.members.findIndex((candidate) => candidate.agentId === member.agentId))
        return {
          avatarKey,
          avatarSrc: MEMBER_AVATARS[avatarKey],
          accent: memberAccentColor(member.color, memberIndex),
        }
      })()
    : null

  switch (message.type) {
    case 'user_text':
      if (message.scheduledTask) return <ScheduledTaskTrigger trigger={message.scheduledTask} />
      return (
        <SelectableChatMessage
          sessionId={sessionId}
          messageId={message.id}
          role="user"
          content={message.content}
        >
          <UserMessage
            content={message.content}
            expertise={message.expertise}
            modelContent={message.commandInput ?? message.modelContent}
            attachments={message.attachments}
            sessionReferences={message.sessionReferences}
            collaboration={message.collaboration}
            branchAction={branchAction}
            editAction={editAction}
            timestamp={message.timestamp}
            sessionId={sessionId ?? undefined}
            teammateFrom={message.teammateFrom}
            teammateAvatarSrc={teammateVisual?.avatarSrc}
            teammateAvatarKey={teammateVisual?.avatarKey}
            teammateAccent={teammateVisual?.accent}
          />
        </SelectableChatMessage>
      )
    case 'assistant_text': {
      const apiError = isCliApiErrorText(message.content)
      return (
        <SelectableChatMessage
          sessionId={sessionId}
          messageId={message.id}
          role="assistant"
          content={message.content}
        >
          <AssistantMessage
            content={message.content}
            apiError={apiError}
            branchAction={branchAction}
            sessionId={sessionId ?? undefined}
            turnChangedFiles={turnChangedFiles}
            turnOutputEvidence={turnOutputEvidence}
            isTurnOutputOwner={isTurnOutputOwner}
            turnCompletion={turnCompletion}
            turnReview={sessionId && turnCompletion?.expertise && (
              <ExpertiseReview sessionId={sessionId} reply={turnCompletion.expertise.reply} turn={turnCompletion.expertise} />
            )}
          />
          {apiError && (
            <MagpieConnectionHint sessionId={sessionId} errorText={message.content} />
          )}
        </SelectableChatMessage>
      )
    }
    case 'thinking':
      // No wrapper padding: the row's own `-mx-2 … px-2` already lands its text
      // on the column's left edge, the same as one inside a run.
      return <ThinkingBlock content={message.content} isActive={message.id === activeThinkingId} disclosureKey={messageDisclosureKey(sessionId, message)} />
    case 'tool_use': {
      const scheduledResult = toolResult && parseScheduledTaskResult(message.toolName, toolResult.content, toolResult.isError)
      if (scheduledResult) return <ScheduledTaskCard result={scheduledResult} />
      if (message.toolName === 'AskUserQuestion' && !message.isPending) {
        return (
          <AskUserQuestion
            sessionId={sessionId}
            requestId={message.permissionRequestId}
            requestInstanceId={message.requestInstanceId}
            agentId={message.agentId}
            displayName={message.displayName}
            toolUseId={message.toolUseId}
            input={message.input}
            result={toolResult?.content}
            supersededByUserMessage={supersededAskUserQuestionIds?.has(message.toolUseId)}
            markerWhenPending={decisionsInComposer}
          />
        )
      }
      // No durationMs prop here on purpose: buildRenderModel only emits a
      // standalone tool_use item for AskUserQuestion, and this branch is reached
      // only while such a call is still pending — so there is never a result to
      // measure against. The badge is wired in ToolCallGroup, the path every
      // other tool call takes.
      return (
        <ToolCallBlock
          toolName={message.toolName}
          input={message.input}
          result={toolResult}
          isPending={message.isPending}
          status={message.status}
          partialInput={message.partialInput}
          disclosureKey={messageDisclosureKey(sessionId, message)}
          toolUseId={message.parentToolUseId ? undefined : message.toolUseId}
          issuerUuid={toolIssuerUuid(message)}
          navigationHighlighted={navigationHighlighted}
          agentTaskNotification={
            message.toolName === 'Agent'
              ? agentTaskNotifications[message.toolUseId]
              : undefined
          }
        />
      )
    }
    case 'tool_result':
      return (
        <ToolResultBlock
          content={message.content}
          isError={message.isError}
          standalone
          disclosureKey={messageDisclosureKey(sessionId, message)}
        />
      )
    case 'permission_request':
      return (
        <PermissionDialog
          key={message.requestInstanceId}
          sessionId={sessionId}
          requestId={message.requestId}
          requestInstanceId={message.requestInstanceId}
          agentId={message.agentId}
          toolName={message.toolName}
          input={message.input}
          description={message.description}
          displayName={message.displayName}
          markerWhenPending={decisionsInComposer}
        />
      )
    case 'error': {
      const businessErrorKey = message.businessErrorCode
        ? `businessError.${message.businessErrorCode}` as TranslationKey
        : null
      const businessErrorText = businessErrorKey ? t(businessErrorKey) : null
      const errorKey = message.code ? `error.${message.code}` as TranslationKey : null
      const errorText = errorKey ? t(errorKey) : null
      const displayMessage =
        businessErrorText && businessErrorText !== businessErrorKey
          ? businessErrorText
          : (errorText && errorText !== errorKey)
            ? errorText
            : message.message
      const showRawDetail =
        (!message.businessErrorCode ||
          BUSINESS_ERRORS_WITH_RAW_DETAIL.has(message.businessErrorCode)) &&
        Boolean(message.message) &&
        message.message.trim() !== '' &&
        message.message !== displayMessage
      return (
        <div className="mb-3 rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3.5 py-2.5 text-[13px] text-[var(--color-on-error-container)]">
          <strong>{t('common.error')}:</strong> {displayMessage}
          {showRawDetail && (
            <div className="mt-1 whitespace-pre-wrap text-xs text-[var(--color-on-error-container)]">
              {message.message}
            </div>
          )}
          <MagpieConnectionHint sessionId={sessionId} errorText={message.message} />
        </div>
      )
    }
    case 'task_summary':
      return <InlineTaskSummary tasks={message.tasks} />
    case 'memory_event':
      return <MemoryEventCard message={message} />
    case 'compact_summary':
      return <CompactStatusDivider message={message} state={message.phase === 'compacting' ? 'compacting' : 'complete'} />
    case 'goal_event':
      return message.action === 'status' && (message.status === 'continuing' || message.status === 'waiting_team')
        ? <GoalStatusDivider message={message} />
        : <GoalEventCard message={message} />
    case 'background_task':
      return <BackgroundTaskEventCard message={message} sessionId={sessionId} />
    case 'system':
      return (
        <div className="mb-3 text-center text-xs text-[var(--color-text-tertiary)]">
          {message.content}
        </div>
      )
  }
})
