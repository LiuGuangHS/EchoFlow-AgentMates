import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useWorkbenchPreferences } from '@/stores/workbenchPreferences'
import { disclosureKeyFor, getDisclosure, setDisclosure } from '../../lib/disclosureMemory'
import { toolIssuerUuid } from '../../lib/trajectory/chatTarget'
import { Check, ChevronRight, CirclePause, CircleStop, CircleX } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { Spinner } from '@/components/ui/Spinner'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { ToolCallBlock, formatDuration } from './ToolCallBlock'
import { isEnterPlanModeTool, isExitPlanModeTool } from './PlanModePreview'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolResultMedia } from './ToolResultImages'
import {
  activityDurationMs,
  activityStepToolCalls,
  buildActivitySegments,
  countFailedToolCalls,
  formatActivitySummary,
  hasUnresolvedToolCalls,
  isToolCallStopped,
  toolCallDurationMs,
  toolResultForCall,
  type ActivityStep,
  type ToolResultMap,
} from './activityGroupModel'
import { useTranslation } from '../../i18n'
import type { UIMessage } from '../../types/chat'

type ToolCall = Extract<UIMessage, { type: 'tool_use' }>

type Props = {
  sessionId?: string | null
  steps: ActivityStep[]
  resultMap: ToolResultMap
  childToolCallsByParent: Map<string, ToolCall[]>
  activeThinkingId?: string | null
  /** When true, the last step is still executing. */
  isStreaming?: boolean
  /**
   * This run is the tail of a turn that is still going, so more steps may land
   * in it. Distinct from `isStreaming`: that one dips false in the gap between
   * one tool resolving and the next starting, many times inside a single run.
   */
  isLive?: boolean
  /** Stable key that survives virtualized row unmount/remount. */
  disclosureKey?: string
  /**
   * A "locate in chat" jump landed on this call. A folded run would hide it,
   * so the run opens (and stays open, as if the reader had clicked) and the
   * row is marked while the jump's highlight lasts.
   */
  revealToolUseId?: string
  revealToolMessageId?: string
  /** Calls whose permission prompt is waiting on the user. */
  awaitingToolUseIds?: ReadonlySet<string>
  /**
   * `inline` opens the run in place. `sheet` (the phone) keeps every run one
   * card: the counted summary, plus the step under way while it runs; a tap
   * opens the whole timeline in a sheet. A run unfolding in place on a phone
   * pushed the conversation off the screen a step at a time.
   */
  presentation?: 'inline' | 'sheet'
}

const MAX_HEADER_ICONS = 3

export function revealedToolCall(calls: ToolCall[], toolUseId?: string, messageId?: string) {
  if (toolUseId === undefined) return undefined
  const matches = calls.filter(call =>
    call.toolUseId === toolUseId && (messageId === undefined || call.id === messageId),
  )
  return matches.length === 1 ? matches[0] : undefined
}

function isAwaiting(toolCall: ToolCall, awaiting?: ReadonlySet<string>): boolean {
  if (!awaiting || awaiting.size === 0) return false
  return awaiting.has(toolCall.toolUseId) ||
    (toolCall.originalToolUseId !== undefined && awaiting.has(toolCall.originalToolUseId))
}

export function ToolSummaryButton({
  icons,
  label,
  expanded,
  onClick,
  touch = false,
  durationMs,
  children,
}: {
  icons: ReactNode
  label: string
  expanded?: boolean
  onClick: () => void
  touch?: boolean
  durationMs?: number
  children: ReactNode
}) {
  return (
    <button
      type="button"
      data-chat-disclosure="true"
      aria-haspopup={expanded === undefined ? 'dialog' : undefined}
      aria-expanded={expanded}
      onClick={onClick}
      title={label}
      className={`flex w-fit max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-2 py-0.5 text-left text-[13px] text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-outline)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] hover:shadow-[var(--shadow-control-lift)] focus:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${touch ? 'min-h-11' : 'min-h-[28px] pointer-coarse:min-h-11 [[data-touch-h5]_&]:min-h-11'}`}
    >
      <span aria-hidden="true" className="flex shrink-0 items-center gap-0.5 text-[var(--color-text-tertiary)]">
        {icons}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span data-activity-summary="" className="min-w-0 truncate font-medium">{label}</span>
        {children}
        {typeof durationMs === 'number' && (
          <span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
            {formatDuration(durationMs)}
          </span>
        )}
      </span>
      <ChevronRight
        size={14}
        strokeWidth={1.75}
        aria-hidden="true"
        className={`shrink-0 text-[var(--color-text-tertiary)] transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
      />
    </button>
  )
}

export function ToolActivityStatus({
  toolCalls,
  resultMap,
  childToolCallsByParent,
  awaitingToolUseIds,
  showsProgress,
  settled,
}: Pick<Props, 'resultMap' | 'childToolCallsByParent' | 'awaitingToolUseIds'> & {
  toolCalls: ToolCall[]
  showsProgress: boolean
  settled: boolean
}) {
  const translate = useTranslation()
  const failedCount = countFailedToolCalls(toolCalls, resultMap, childToolCallsByParent)
  function hasApproval(toolCall: ToolCall): boolean {
    if (!toolResultForCall(toolCall, resultMap) && toolCall.status !== 'stopped' && isAwaiting(toolCall, awaitingToolUseIds)) return true
    return childToolCallsByParent.get(toolCall.toolUseId)?.some(hasApproval) ?? false
  }
  const waiting = Boolean(awaitingToolUseIds?.size) && toolCalls.some(hasApproval)
  if (waiting || failedCount > 0) {
    return (
      <>
        {waiting && (
          <Badge tone="warning" icon={<CirclePause size={12} strokeWidth={1.75} aria-hidden="true" />} wrap className="max-w-full">
            {translate('permission.awaitingApproval')}
          </Badge>
        )}
        {failedCount > 0 && (
          <Badge tone="danger" icon={<CircleX size={12} strokeWidth={1.75} aria-hidden="true" />} wrap className="max-w-full">
            {translate('toolGroup.failedCount', { count: failedCount })}
          </Badge>
        )}
      </>
    )
  }
  if (showsProgress) {
    return (
      <Badge tone="info" icon={<Spinner size={12} />} wrap className="max-w-full">
        {translate('agentStatus.running')}
      </Badge>
    )
  }
  if (!settled) return null
  function hasStopped(call: ToolCall): boolean {
    return isToolCallStopped(call, toolResultForCall(call, resultMap)) ||
      (childToolCallsByParent.get(call.toolUseId)?.some(hasStopped) ?? false)
  }
  const stopped = toolCalls.some(hasStopped)
  return (
    <span className="inline-flex shrink-0">
      {stopped
        ? <CircleStop size={14} strokeWidth={1.75} aria-hidden="true" />
        : <Check size={14} strokeWidth={1.75} aria-hidden="true" className="text-[var(--color-success)]" />}
      <span className="sr-only">{translate(stopped ? 'agentStatus.stopped' : 'agentStatus.done')}</span>
    </span>
  )
}

/**
 * The vertical rail of a run: a 1px line through the centres of the rows'
 * 22px nodes. It runs behind the details too, so an opened diff or terminal
 * still reads as hanging off its step.
 */
export function ToolTimeline({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div data-tool-timeline="" className={`relative ${className}`}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-3 left-[10.5px] top-3 w-px bg-[var(--color-outline)]"
      />
      {children}
    </div>
  )
}

/**
 * One contiguous run of thinking + tool calls.
 *
 * It plays open while it runs, so the reader can watch the work, then folds
 * itself into a single counted line the moment it finishes: `思考 2 次、读取
 * 1 个文件、运行 1 条命令`. Standing rows open forever flattened the transcript —
 * machinery took as much room as the sentences it produced, and nothing looked
 * more important than anything else. A counted digest is small enough to skip
 * and specific enough to be worth reading, which a vaguer "ran some commands"
 * never was.
 *
 * Clicking pins the reader's choice: from then on that run stays as they left
 * it, instead of snapping shut under them when the next step resolves.
 *
 * A run holding exactly one tool call never summarises: "Read 1 file" over a
 * hidden `Read MessageList.tsx` row is strictly less than the row itself.
 */
export const ActivityGroup = memo(function ActivityGroup({
  sessionId,
  steps,
  resultMap,
  childToolCallsByParent,
  activeThinkingId,
  isStreaming,
  isLive = false,
  disclosureKey,
  revealToolUseId,
  revealToolMessageId,
  awaitingToolUseIds,
  presentation = 'inline',
}: Props) {
  const t = useTranslation()
  const detailed = useWorkbenchPreferences(state => state.activityDisplay === 'detailed')
  const [sheetOpen, setSheetOpen] = useState(false)
  /** null = follow the run's own state; set = the reader decided. */
  const [pinnedCollapsedLocal, setPinnedCollapsedLocal] = useState<boolean | null>(null)
  const pinnedCollapsed = disclosureKey
    ? (getDisclosure(disclosureKey) ?? pinnedCollapsedLocal)
    : pinnedCollapsedLocal
  const setPinnedCollapsed = (next: boolean | null) => {
    setPinnedCollapsedLocal(next)
    if (disclosureKey && next !== null) setDisclosure(disclosureKey, next)
  }

  const toolCalls = useMemo(() => activityStepToolCalls(steps), [steps])
  const reveal = revealedToolCall(toolCalls, revealToolUseId, revealToolMessageId)
  const revealsHere = reveal !== undefined
  useEffect(() => {
    if (revealsHere) setPinnedCollapsed(false)
    // Pin once per request; `setPinnedCollapsed` is recreated every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealsHere, revealToolUseId, revealToolMessageId])
  const hasActiveThinking = Boolean(activeThinkingId) && steps.some(
    (step) => step.kind === 'thinking' && step.message.id === activeThinkingId,
  )
  const isRunning =
    Boolean(isStreaming) ||
    hasActiveThinking ||
    hasUnresolvedToolCalls(toolCalls, resultMap, childToolCallsByParent)
  // Only a run that is still being written to may claim to be in progress. A
  // transcript whose last call never got a result (the process died) is
  // unresolved forever, and a spinner on it would be a lie.
  const showsProgress = isRunning && (isLive || Boolean(isStreaming) || hasActiveThinking)
  // Keyed off "still being written to", never off "a tool is executing right
  // now". The latter flickers: a run of six tools resolves and restarts six
  // times, and folding on each gap made the whole block open and shut under the
  // reader while they were trying to watch it.
  // Open in the same render the request arrives in, so the row is in the DOM
  // for the scroll that follows; the effect above makes it stick.
  const collapsed = revealsHere ? false : (pinnedCollapsed ?? (!isLive && !detailed))
  const rowProps = {
    sessionId,
    resultMap,
    childToolCallsByParent,
    revealToolMessageId: reveal?.id,
    awaitingToolUseIds,
    live: showsProgress,
  }

  const soleToolCall = steps.length === 1 && steps[0]?.kind === 'tool' ? steps[0].toolCall : null
  if (soleToolCall && presentation === 'inline') {
    return (
      <div>
        <div
          data-testid="activity-group"
          data-single-step="true"
        >
          <ToolTimeline>
            <ActivityToolRow toolCall={soleToolCall} {...rowProps} />
          </ToolTimeline>
        </div>
      </div>
    )
  }

  const segments = buildActivitySegments(steps, t)
  const stoppedWrite = soleToolCall?.toolName === 'Write' &&
    isToolCallStopped(soleToolCall, toolResultForCall(soleToolCall, resultMap))
  const summaryText = stoppedWrite ? t('tool.createFile') : formatActivitySummary(segments, t)
  // One glyph per kind of work: searching the web and reading a page share the
  // globe, and two globes side by side read as a rendering glitch.
  const headerIcons = segments
    .filter((segment, index) => segments.findIndex((other) => other.icon === segment.icon) === index)
    .slice(0, MAX_HEADER_ICONS)

  const opensSheet = presentation === 'sheet' && !detailed
  const summary = (
    <ToolSummaryButton
      icons={headerIcons.map(segment => <segment.icon key={segment.key} size={14} strokeWidth={1.75} />)}
      label={summaryText}
      expanded={opensSheet ? undefined : !collapsed}
      onClick={opensSheet ? () => setSheetOpen(true) : () => setPinnedCollapsed(!collapsed)}
      touch={presentation === 'sheet'}
      durationMs={isRunning ? undefined : activityDurationMs(steps, resultMap)}
    >
      <ToolActivityStatus
        toolCalls={toolCalls}
        resultMap={resultMap}
        childToolCallsByParent={childToolCallsByParent}
        awaitingToolUseIds={awaitingToolUseIds}
        showsProgress={showsProgress}
        settled={!isRunning}
      />
    </ToolSummaryButton>
  )

  if (opensSheet) {
    const lastToolStep = [...steps].reverse().find((step) => step.kind === 'tool')
    const liveToolCall = showsProgress && lastToolStep?.kind === 'tool' ? lastToolStep.toolCall : null
    const timeline = (
      <ToolTimeline>
        {steps.map((step) => step.kind === 'thinking' ? (
          <TimelineThinking
            key={step.message.id}
            disclosureKey={disclosureKeyFor(sessionId, 'thinking', step.message.id)}
            content={step.message.content}
            isActive={step.message.id === activeThinkingId}
          />
        ) : (
          <ActivityToolRow key={step.toolCall.id} toolCall={step.toolCall} {...rowProps} />
        ))}
      </ToolTimeline>
    )
    return (
      <div
        data-testid="activity-group"
        data-presentation="sheet"
        data-running={isRunning ? 'true' : 'false'}
        className="min-w-0"
      >
        {summary}
        {liveToolCall ? (
          <div data-testid="activity-live-step" className="mt-1 min-w-0 bg-[var(--color-surface-container-lowest)]">
            <ToolTimeline>
              <ActivityToolRow toolCall={liveToolCall} {...rowProps} />
            </ToolTimeline>
          </div>
        ) : null}
        {!liveToolCall ? <CollapsedRunImages toolCalls={toolCalls} resultMap={resultMap} /> : null}
        <MobileBottomSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title={summaryText}
          closeLabel={t('common.close')}
          testId="activity-timeline-sheet"
          tall
          contentClassName="px-3 py-2"
        >
          {timeline}
        </MobileBottomSheet>
      </div>
    )
  }

  return (
    <div>
      <div
        data-testid="activity-group"
        data-expanded={collapsed ? 'false' : 'true'}
        data-running={isRunning ? 'true' : 'false'}
      >
        {summary}

        {/* Folding hides the rows, and with them any picture a tool returned.
            Open, each row shows its own, so these exist only while folded. */}
        {collapsed ? <CollapsedRunImages toolCalls={toolCalls} resultMap={resultMap} /> : null}

        {!collapsed && (
          <ToolTimeline className="mt-0.5 min-w-0 bg-[var(--color-surface-container-lowest)]">
            {steps.map((step) => step.kind === 'thinking' ? (
              <TimelineThinking
                key={step.message.id}
                disclosureKey={disclosureKeyFor(sessionId, 'thinking', step.message.id)}
                content={step.message.content}
                isActive={step.message.id === activeThinkingId}
              />
            ) : (
              <ActivityToolRow key={step.toolCall.id} toolCall={step.toolCall} {...rowProps} />
            ))}
          </ToolTimeline>
        )}
      </div>
    </div>
  )
})

/** A thought on the rail: a small hollow stop, its row hung on the text column. */
const TimelineThinking = memo(function TimelineThinking({ content, isActive, disclosureKey }: {
  content: string
  isActive: boolean
  disclosureKey?: string
}) {
  return (
    <div className="relative pl-[30px]">
      <span
        aria-hidden="true"
        className="absolute left-[7px] top-[10px] h-2 w-2 rounded-full border border-[var(--color-outline)] bg-[var(--color-surface)]"
      />
      <ThinkingBlock key={disclosureKey} content={content} isActive={isActive} disclosureKey={disclosureKey} />
    </div>
  )
})

/**
 * Keep top-level pictures and MCP links under the folded summary. Pass the
 * original content to the memoized row renderer even when streaming rebuilds
 * the result map. Child calls keep their pictures in their own rows.
 */
function CollapsedRunImages({
  toolCalls,
  resultMap,
}: {
  toolCalls: ToolCall[]
  resultMap: ToolResultMap
}) {
  return toolCalls.map(call => {
    const result = toolResultForCall(call, resultMap)
    return result ? (
      <ToolResultMedia
        key={call.id}
        toolName={call.toolName}
        input={call.input}
        content={result.content}
        isError={result.isError}
        className="pb-1 pt-1"
      />
    ) : null
  })
}

type ActivityToolRowProps = {
  sessionId?: string | null
  toolCall: ToolCall
  resultMap: ToolResultMap
  childToolCallsByParent: Map<string, ToolCall[]>
  revealToolMessageId?: string
  awaitingToolUseIds?: ReadonlySet<string>
  /** The run is still being written to, so a resultless call is executing. */
  live?: boolean
}

const NO_CHILD_TOOL_CALLS: ToolCall[] = []

/**
 * Whether `toolCall`'s row, and the rows it dispatched, read the same inputs
 * from both prop sets. The maps themselves are rebuilt from the whole
 * transcript on every streamed token, so comparing them by identity would
 * re-render every row of a run on every token — a live /goal run reached 1,400
 * rows and stalled the window for seconds (#1480). The message objects inside
 * them keep their identity until that message itself changes.
 */
function sameRowInputs(
  toolCall: ToolCall,
  prev: ActivityToolRowProps,
  next: ActivityToolRowProps,
): boolean {
  if (toolResultForCall(toolCall, prev.resultMap) !== toolResultForCall(toolCall, next.resultMap)) return false
  if (isAwaiting(toolCall, prev.awaitingToolUseIds) !== isAwaiting(toolCall, next.awaitingToolUseIds)) return false
  const prevChildren = prev.childToolCallsByParent.get(toolCall.toolUseId) ?? NO_CHILD_TOOL_CALLS
  const nextChildren = next.childToolCallsByParent.get(toolCall.toolUseId) ?? NO_CHILD_TOOL_CALLS
  if (prevChildren.length !== nextChildren.length) return false
  return nextChildren.every((child, index) => (
    child === prevChildren[index] && sameRowInputs(child, prev, next)
  ))
}

/** A tool row plus, indented under it on its own rail, the rows of anything it dispatched. */
export const ActivityToolRow = memo(function ActivityToolRow({
  sessionId,
  toolCall,
  resultMap,
  childToolCallsByParent,
  revealToolMessageId,
  awaitingToolUseIds,
  live = false,
}: ActivityToolRowProps) {
  const result = toolResultForCall(toolCall, resultMap)
  const childToolCalls = childToolCallsByParent.get(toolCall.toolUseId) ?? NO_CHILD_TOOL_CALLS
  // Plan cards use the original result to display the decision.
  const stopped = isToolCallStopped(toolCall, result) &&
    !isEnterPlanModeTool(toolCall.toolName) && !isExitPlanModeTool(toolCall.toolName)

  return (
    <div data-chat-anchor-id={toolCall.id}>
      <ToolCallBlock
        disclosureKey={disclosureKeyFor(sessionId, 'tool_use', toolCall.id, toolCall.toolUseId)}
        chrome="row"
        toolName={toolCall.toolName}
        input={toolCall.input}
        // The transcript's own result object, not a copy: `ToolCallBlock` is
        // memoized, and a fresh `{ content, isError }` here defeated it.
        result={stopped ? null : result ?? null}
        isPending={!stopped && toolCall.isPending}
        status={stopped ? 'stopped' : toolCall.status}
        partialInput={toolCall.partialInput}
        durationMs={toolCallDurationMs(toolCall, result)}
        toolUseId={toolCall.parentToolUseId ? undefined : toolCall.toolUseId}
        issuerUuid={toolIssuerUuid(toolCall)}
        navigationHighlighted={toolCall.id === revealToolMessageId}
        awaitingApproval={!stopped && !result && isAwaiting(toolCall, awaitingToolUseIds)}
        running={live && !result && toolCall.status !== 'stopped'}
      />
      {childToolCalls.length > 0 && (
        <ToolTimeline className="ml-[30px]">
          {childToolCalls.map((childToolCall) => (
            <ActivityToolRow
              key={childToolCall.id}
              sessionId={sessionId}
              toolCall={childToolCall}
              resultMap={resultMap}
              childToolCallsByParent={childToolCallsByParent}
              awaitingToolUseIds={awaitingToolUseIds}
              live={live}
            />
          ))}
        </ToolTimeline>
      )}
    </div>
  )
}, (prev, next) => (
  prev.sessionId === next.sessionId &&
  prev.toolCall === next.toolCall &&
  prev.live === next.live &&
  prev.revealToolMessageId === next.revealToolMessageId &&
  sameRowInputs(next.toolCall, prev, next)
))
