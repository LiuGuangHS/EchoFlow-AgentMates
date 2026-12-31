import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  BookMarked,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CirclePause,
  CircleStop,
  CircleX,
  Settings,
} from 'lucide-react'
import { ToolCallBlock, formatDuration, type ToolCallChrome } from './ToolCallBlock'
import { ToolResultBlock, extractTextContent as toolResultText } from './ToolResultBlock'
import { ActivityGroup, ActivityToolRow, revealedToolCall, ToolActivityStatus, ToolSummaryButton, ToolTimeline } from './ActivityGroup'
import { ThinkingBlock } from './ThinkingBlock'
import {
  activityDurationMs,
  activityStepToolCalls,
  hasUnresolvedToolCalls,
  toActivitySteps,
  toolCallDurationMs,
  toolResultForCall,
  type ActivityStep,
  type ToolResultMap,
} from './activityGroupModel'
import { ImageGenerationGroup, type ImageGenerationItem } from './ImageGenerationBlock'
import { isImageGenerationToolName } from './imageGenerationTools'
import { useAgentRunActivity } from './useAgentRunActivity'
import { useToolDisclosure } from './useToolDisclosure'
import { disclosureKeyFor, getDisclosure } from '@/lib/disclosureMemory'
import { toolVerb } from './toolCallPresentation'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'
import { Spinner } from '@/components/ui/Spinner'
import { Badge, type Tone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { Modal } from '@/components/ui/Modal'
import { useTranslation } from '../../i18n'
import type { TranslationKey } from '../../i18n'
import { useTabStore } from '../../stores/tabStore'
import { isRootedLocalPath } from '@/lib/handlePreviewLink'
import { memorySettingsLink } from '@/lib/memoryNavigation'
import { useMemoryStore } from '@/stores/memoryStore'
import type { MemoryProject } from '@/types/memory'
import { listPendingPermissions, useChatStore } from '../../stores/chatStore'
import type { AgentTaskNotification, BackgroundAgentTask, UIMessage } from '../../types/chat'
import { AGENT_LIFECYCLE_TYPES } from '../../types/team'

type ToolCall = Extract<UIMessage, { type: 'tool_use' }>
type ToolResult = Extract<UIMessage, { type: 'tool_result' }>
type MemoryToolFile = {
  path: string
  label: string
  action?: 'saved' | 'referenced'
  lineHint?: string
  preview?: string
}

type MemoryToolActivity = {
  confirmed: MemoryToolFile[]
  unconfirmed: MemoryToolFile[]
}

export { toolCallDurationMs } from './activityGroupModel'

function imageGenerationItems(
  toolCalls: ToolCall[],
  resultMap: ToolResultMap,
): ImageGenerationItem[] {
  return toolCalls.map((toolCall) => {
    const result = toolResultForCall(toolCall, resultMap)
    return {
      id: toolCall.id,
      input: toolCall.input,
      result: result ? { content: result.content, isError: result.isError } : null,
      durationMs: toolCallDurationMs(toolCall, result),
    }
  })
}

// Older pages can prepend calls to a run. Keep the reader's choice on a
// surviving execution even when its message is no longer first.
function groupDisclosureKey(sessionId: string | null | undefined, kind: string, toolCalls: ToolCall[]) {
  if (!sessionId) return undefined
  let firstKey: string | undefined
  for (const tool of toolCalls) {
    const key = disclosureKeyFor(sessionId, kind, tool.id, tool.toolUseId)
    firstKey ??= key
    if (getDisclosure(key) !== undefined) return key
  }
  return firstKey
}

function useGroupDisclosure(key: string | undefined, revealId?: string) {
  const { expanded, toggleExpanded } = useToolDisclosure(key)
  const previousReveal = useRef<string>()
  useEffect(() => {
    if (revealId && revealId !== previousReveal.current && !expanded) toggleExpanded()
    previousReveal.current = revealId
  }, [expanded, revealId, toggleExpanded])
  // Mount the row for scroll alignment now, then remember the reader's choice.
  return { expanded: expanded || Boolean(revealId), toggleExpanded }
}

export type AgentActivityTarget = {
  sessionId: string
  toolUseId: string
  taskId?: string
}

/**
 * Maps a card's own ids onto the run that `/subagents/by-tool` can resolve.
 *
 * The session timeline addresses an Agent card with the session it is rendered
 * in; an agent run's own page renders the same cards but its tab id is
 * `subagent:*`, and a nested child has to be addressed through its parent's
 * tool ref. Without this hook the detail fetch would 404 for both.
 */
export type ResolveAgentActivityTarget = (input: AgentActivityTarget) => AgentActivityTarget | null

type Props = {
  sessionId?: string | null
  onOpenAgentRun?: (payload: OpenAgentRunPayload) => void
  resolveAgentActivityTarget?: ResolveAgentActivityTarget
  toolCalls: ToolCall[]
  /**
   * The run in transcript order, including any thinking blocks that happened
   * between the tool calls. Optional: callers that only have tool calls (and
   * every test predating the activity-group rollup) get an equivalent
   * tools-only run derived from `toolCalls`.
   */
  steps?: ActivityStep[]
  resultMap: ToolResultMap
  childToolCallsByParent: Map<string, ToolCall[]>
  agentTaskNotifications: Record<string, AgentTaskNotification>
  agentTaskStatuses?: Record<string, BackgroundAgentTask['status']>
  activeThinkingId?: string | null
  showOpenRun?: boolean
  /** When true, the last tool is still executing. */
  isStreaming?: boolean
  /** This run is the tail of a turn that is still producing into it. */
  isLive?: boolean
  /** Stable key that survives virtualized row unmount/remount. */
  disclosureKey?: string
  /** A "locate in chat" jump targets this call: open its run and mark its row. */
  revealToolUseId?: string
  revealToolMessageId?: string
  /** See ActivityGroup: the phone folds each run into a card. */
  activityPresentation?: 'inline' | 'sheet'
}

export type OpenAgentRunPayload = {
  sessionId: string
  toolUseId: string
  title: string
}

export const ToolCallGroup = memo(function ToolCallGroup({
  sessionId,
  onOpenAgentRun,
  resolveAgentActivityTarget,
  toolCalls,
  steps,
  resultMap,
  childToolCallsByParent,
  agentTaskNotifications,
  agentTaskStatuses,
  activeThinkingId,
  showOpenRun = true,
  isStreaming,
  isLive = false,
  disclosureKey,
  revealToolUseId,
  revealToolMessageId,
  activityPresentation = 'inline',
}: Props) {
  const resolvedSteps = useMemo(() => steps ?? toActivitySteps(toolCalls), [steps, toolCalls])
  // An empty host response is authoritative. Only the initial state has no lookup context.
  const projects = useMemoryStore(state =>
    state.projects.length === 0 && state.projectCwd === undefined ? undefined : state.projects,
  )
  const memory = groupMemorySteps(resolvedSteps, resultMap, projects)
  if (memory) {
    const { activity, calls, regularSteps } = memory
    return (
      <div className={regularSteps.length > 0 ? 'space-y-2' : ''}>
        <MemoryToolActivityGroup
          activity={activity}
          sessionId={sessionId}
          toolCalls={calls}
          revealToolMessageId={revealedToolCall(calls, revealToolUseId, revealToolMessageId)?.id}
          resultMap={resultMap}
          childToolCallsByParent={childToolCallsByParent}
          isStreaming={isStreaming}
          isLive={isLive}
          activityPresentation={activityPresentation}
        />
        {regularSteps.length > 0 ? (
          <ToolCallGroupContent
            sessionId={sessionId}
            onOpenAgentRun={onOpenAgentRun}
            resolveAgentActivityTarget={resolveAgentActivityTarget}
            steps={regularSteps}
            resultMap={resultMap}
            childToolCallsByParent={childToolCallsByParent}
            agentTaskNotifications={agentTaskNotifications}
            agentTaskStatuses={agentTaskStatuses}
            activeThinkingId={activeThinkingId}
            showOpenRun={showOpenRun}
            isStreaming={isStreaming && regularSteps.some(step => step.kind === 'tool' && !toolResultForCall(step.toolCall, resultMap))}
            isLive={isLive}
            disclosureKey={disclosureKey}
            revealToolUseId={revealToolUseId}
            revealToolMessageId={revealToolMessageId}
            activityPresentation={activityPresentation}
          />
        ) : null}
      </div>
    )
  }

  return (
    <ToolCallGroupContent
      sessionId={sessionId}
      onOpenAgentRun={onOpenAgentRun}
      resolveAgentActivityTarget={resolveAgentActivityTarget}
      steps={resolvedSteps}
      resultMap={resultMap}
      childToolCallsByParent={childToolCallsByParent}
      agentTaskNotifications={agentTaskNotifications}
      agentTaskStatuses={agentTaskStatuses}
      activeThinkingId={activeThinkingId}
      showOpenRun={showOpenRun}
      isStreaming={isStreaming}
      isLive={isLive}
      disclosureKey={disclosureKey}
      revealToolUseId={revealToolUseId}
      revealToolMessageId={revealToolMessageId}
      activityPresentation={activityPresentation}
    />
  )
})

type ContentProps = Omit<Props, 'toolCalls' | 'steps'> & { steps: ActivityStep[] }

function ToolCallGroupContent({
  sessionId,
  onOpenAgentRun,
  resolveAgentActivityTarget,
  steps,
  resultMap,
  childToolCallsByParent,
  agentTaskNotifications,
  agentTaskStatuses,
  activeThinkingId,
  showOpenRun = true,
  isStreaming,
  isLive = false,
  disclosureKey,
  revealToolUseId,
  revealToolMessageId,
  activityPresentation = 'inline',
}: ContentProps) {
  const toolCalls = activityStepToolCalls(steps)
  const allAgents = toolCalls.length > 0 && toolCalls.every((toolCall) => toolCall.toolName === 'Agent')
  const awaitingToolUseIds = useAwaitingToolUseIds(sessionId, allAgents)
  const hasImageGeneration = toolCalls.some((toolCall) => isImageGenerationToolName(toolCall.toolName))
  const hasNonImageSteps = steps.some(
    (step) => step.kind === 'thinking' || !isImageGenerationToolName(step.toolCall.toolName),
  )
  if (hasImageGeneration && hasNonImageSteps) {
    const segments: Array<
      | { kind: 'images'; toolCalls: ToolCall[] }
      | { kind: 'regular'; steps: ActivityStep[] }
    > = []
    let regularSteps: ActivityStep[] = []
    let imageToolCalls: ToolCall[] = []
    const flushRegularSteps = () => {
      if (regularSteps.length === 0) return
      segments.push({ kind: 'regular', steps: regularSteps })
      regularSteps = []
    }
    const flushImageCalls = () => {
      if (imageToolCalls.length === 0) return
      segments.push({ kind: 'images', toolCalls: imageToolCalls })
      imageToolCalls = []
    }

    for (const step of steps) {
      if (step.kind === 'tool' && isImageGenerationToolName(step.toolCall.toolName)) {
        flushRegularSteps()
        imageToolCalls.push(step.toolCall)
      } else {
        flushImageCalls()
        regularSteps.push(step)
      }
    }
    flushRegularSteps()
    flushImageCalls()

    return (
      <div className="space-y-2">
        {segments.map((segment, index) => segment.kind === 'images' ? (
          <ImageGenerationGroup
            key={segment.toolCalls.map((toolCall) => toolCall.id).join(':')}
            items={imageGenerationItems(segment.toolCalls, resultMap)}
          />
        ) : (
          <ToolCallGroupContent
            key={`regular-${index}`}
            sessionId={sessionId}
            onOpenAgentRun={onOpenAgentRun}
            resolveAgentActivityTarget={resolveAgentActivityTarget}
            steps={segment.steps}
            resultMap={resultMap}
            childToolCallsByParent={childToolCallsByParent}
            agentTaskNotifications={agentTaskNotifications}
            agentTaskStatuses={agentTaskStatuses}
            activeThinkingId={activeThinkingId}
            showOpenRun={showOpenRun}
            isStreaming={isStreaming}
            revealToolUseId={revealToolUseId}
            revealToolMessageId={revealToolMessageId}
            activityPresentation={activityPresentation}
          />
        ))}
      </div>
    )
  }

  if (toolCalls.length === 0) {
    return (
      <>
        {steps.map((step) => {
          if (step.kind !== 'thinking') return null
          const key = disclosureKeyFor(sessionId, 'thinking', step.message.id)
          return (
            <ThinkingBlock
              key={key ?? step.message.id}
              disclosureKey={key}
              content={step.message.content}
              isActive={step.message.id === activeThinkingId}
            />
          )
        })}
      </>
    )
  }

  if (allAgents) {
    return (
      <AgentToolGroup
        disclosureKey={groupDisclosureKey(sessionId, 'agents', toolCalls) ?? disclosureKey}
        revealToolMessageId={revealedToolCall(toolCalls, revealToolUseId, revealToolMessageId)?.id}
        awaitingToolUseIds={awaitingToolUseIds}
        sessionId={sessionId}
        onOpenAgentRun={onOpenAgentRun}
        resolveAgentActivityTarget={resolveAgentActivityTarget}
        toolCalls={toolCalls}
        resultMap={resultMap}
        childToolCallsByParent={childToolCallsByParent}
        agentTaskNotifications={agentTaskNotifications}
        agentTaskStatuses={agentTaskStatuses}
        showOpenRun={showOpenRun}
        activityPresentation={activityPresentation}
      />
    )
  }

  const allImageGeneration = toolCalls.length > 0 && toolCalls.every((toolCall) => isImageGenerationToolName(toolCall.toolName))
  if (allImageGeneration) {
    return (
      <ImageGenerationGroup items={imageGenerationItems(toolCalls, resultMap)} />
    )
  }

  const activityKey = disclosureKey ?? groupDisclosureKey(sessionId, 'activity', toolCalls)
  return (
    <ActivityGroup
      key={activityKey}
      sessionId={sessionId}
      steps={steps}
      resultMap={resultMap}
      childToolCallsByParent={childToolCallsByParent}
      activeThinkingId={activeThinkingId}
      isStreaming={isStreaming}
      isLive={isLive}
      disclosureKey={activityKey}
      revealToolUseId={revealToolUseId}
      revealToolMessageId={revealToolMessageId}
      awaitingToolUseIds={awaitingToolUseIds}
      presentation={activityPresentation}
    />
  )
}

const NO_AWAITING_TOOL_USE_IDS: ReadonlySet<string> = new Set()

/**
 * Calls of this session whose permission prompt is waiting on the user, so the
 * run can mark them amber. Selected as a joined string so a group re-renders
 * only when that set actually changes, not on every streamed token.
 */
function useAwaitingToolUseIds(sessionId: string | null | undefined, forAgents: boolean): ReadonlySet<string> {
  const key = useChatStore((state) => {
    if (!sessionId) return ''
    const session = state.sessions[sessionId]
    if (!session) return ''
    return listPendingPermissions(session)
      .map((permission) => {
        if (!forAgents) return permission.toolUseId
        // A child tool ID alone does not identify its parent agent.
        return permission.parentToolUseId ?? (permission.toolName === 'Agent' ? permission.toolUseId : undefined)
      })
      .filter(Boolean)
      .sort()
      .join('\n')
  })
  return useMemo(() => (key ? new Set(key.split('\n')) : NO_AWAITING_TOOL_USE_IDS), [key])
}

function MemoryToolActivityGroup({
  activity,
  sessionId,
  toolCalls,
  revealToolMessageId,
  resultMap,
  childToolCallsByParent,
  isStreaming,
  isLive,
  activityPresentation,
}: Pick<Props, 'sessionId' | 'toolCalls' | 'revealToolMessageId' | 'resultMap' | 'childToolCallsByParent' | 'isStreaming' | 'isLive' | 'activityPresentation'> & {
  activity: MemoryToolActivity
}) {
  const disclosureKey = groupDisclosureKey(sessionId, 'memory', toolCalls)
  const { expanded, toggleExpanded } = useGroupDisclosure(disclosureKey, revealToolMessageId)
  const { expanded: detailsExpanded, toggleExpanded: toggleDetails } = useGroupDisclosure(
    disclosureKeyFor(disclosureKey, 'details'), revealToolMessageId,
  )
  const t = useTranslation()
  const awaitingToolUseIds = useAwaitingToolUseIds(sessionId, false)
  const settled = !hasUnresolvedToolCalls(toolCalls, resultMap, childToolCallsByParent)
  const showsProgress = !settled && Boolean(isLive || isStreaming)
  const { confirmed, unconfirmed } = activity
  const saved = confirmed.filter(file => file.action === 'saved').length
  const label = saved > 0
    ? t('chat.memorySavedFromToolsTitle', { count: saved })
    : confirmed.length > 0
      ? t('chat.memoryReferencedTitle', { count: confirmed.length })
      : t('settings.memory.files')
  // Keep attempted paths visible without displacing or counting confirmed files.
  const visibleFiles = [...confirmed, ...unconfirmed].slice(0, 4)
  const openMemorySettings = memorySettingsLink()
  const FileRow = openMemorySettings ? 'button' : 'div'
  const hiddenCount = Math.max(0, confirmed.length - visibleFiles.length)

  return (
    <div className="min-w-0">
      <div
        data-testid="memory-tool-activity-card"
        className={expanded ? 'rounded-[var(--radius-md)] border border-[var(--color-memory-border)] bg-[var(--color-memory-surface)]' : undefined}
      >
        <ToolSummaryButton
          icons={<BookMarked size={14} strokeWidth={1.75} className="text-[var(--color-memory-accent)]" />}
          label={label}
          expanded={expanded}
          onClick={toggleExpanded}
          touch={activityPresentation === 'sheet'}
          durationMs={settled ? activityDurationMs(toActivitySteps(toolCalls), resultMap) : undefined}
        >
          <ToolActivityStatus
            toolCalls={toolCalls}
            resultMap={resultMap}
            childToolCallsByParent={childToolCallsByParent}
            awaitingToolUseIds={awaitingToolUseIds}
            settled={settled}
            showsProgress={showsProgress}
          />
        </ToolSummaryButton>

        {expanded ? (
          <div className="border-t border-[var(--color-border)] px-3 py-2.5">
            <div className="space-y-1.5">
              {visibleFiles.map((file) => (
                <FileRow
                  key={file.path}
                  type={openMemorySettings ? 'button' : undefined}
                  title={file.path}
                  onClick={openMemorySettings && (() => openMemorySettings(file.path))}
                  className={`group flex w-full items-start gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left ${openMemorySettings ? 'transition-colors hover:bg-[var(--color-surface-hover)] focus:outline-none focus-visible:shadow-[var(--shadow-focus-ring)]' : ''}`}
                >
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--color-memory-border)] bg-[var(--color-memory-icon-bg)] text-[var(--color-text-tertiary)] group-hover:text-[var(--color-memory-accent)]">
                    {openMemorySettings ? <Settings size={12} strokeWidth={2} aria-hidden="true" /> : <BookMarked size={12} aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="truncate text-[13px] font-medium text-[var(--color-text-primary)]">
                        {file.label}
                      </span>
                      {file.action === 'saved' && saved < confirmed.length + unconfirmed.length && (
                        <span className="text-[12px] text-[var(--color-memory-accent)]">
                          {t('settings.memory.saved')}
                        </span>
                      )}
                      {file.lineHint ? (
                        <span className="shrink-0 text-[12px] text-[var(--color-text-tertiary)]">
                          {file.lineHint}
                        </span>
                      ) : null}
                    </span>
                    {file.preview ? (
                      <span className="mt-0.5 line-clamp-2 text-[12px] leading-5 text-[var(--color-text-secondary)]">
                        {file.preview}
                      </span>
                    ) : null}
                  </span>
                </FileRow>
              ))}
              {hiddenCount > 0 ? (
                <div className="px-2 py-1 text-[12px] text-[var(--color-text-tertiary)]">
                  {t('chat.memoryMoreFiles', { count: hiddenCount })}
                </div>
              ) : null}
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={toggleDetails}
              data-chat-disclosure="true"
              aria-expanded={detailsExpanded}
              className="mt-2"
              icon={detailsExpanded
                ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                : <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />}
            >
              {t('chat.memoryTechnicalDetails')}
            </Button>

            {detailsExpanded ? (
              <ToolTimeline className="mt-2 min-w-0 bg-[var(--color-surface-container-lowest)]">
                {toolCalls.map((toolCall) => (
                  <ActivityToolRow
                    key={toolCall.id}
                    sessionId={sessionId}
                    toolCall={toolCall}
                    revealToolMessageId={revealToolMessageId}
                    resultMap={resultMap}
                    childToolCallsByParent={childToolCallsByParent}
                    awaitingToolUseIds={awaitingToolUseIds}
                    live={showsProgress}
                  />
                ))}
              </ToolTimeline>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

function AgentToolGroup({
  disclosureKey,
  revealToolMessageId,
  awaitingToolUseIds,
  activityPresentation,
  sessionId,
  onOpenAgentRun,
  resolveAgentActivityTarget,
  toolCalls,
  resultMap,
  childToolCallsByParent,
  agentTaskNotifications,
  agentTaskStatuses,
  showOpenRun = true,
}: Props & { awaitingToolUseIds: ReadonlySet<string> }) {
  const { expanded, toggleExpanded } = useGroupDisclosure(disclosureKey, revealToolMessageId)
  const t = useTranslation()
  const counts = { waiting: 0, failed: 0, running: 0, stopped: 0, done: 0 }
  const agents = toolCalls.map(toolCall => {
    const id = toolCall.toolUseId
    const result = toolResultForCall(toolCall, resultMap)
    const isLaunchResult = isAgentLaunchResult(result?.content)
    const agentTaskNotification = agentTaskNotifications[id]
    const status = getAgentStatus({
      result,
      isLaunchResult,
      stopped: toolCall.status === 'stopped',
      awaiting: awaitingToolUseIds.has(id),
      childCount: childToolCallsByParent.get(id)?.length ?? 0,
      taskStatus: agentTaskNotification?.status ?? agentTaskStatuses?.[id],
    })
    counts[status === 'starting' ? 'running' : status]++
    const elapsedMs = agentTaskNotification?.usage?.durationMs ?? (isLaunchResult ? undefined : toolCallDurationMs(toolCall, result))
    return { toolCall, status, isLaunchResult, agentTaskNotification, elapsedMs }
  })
  const states = AGENT_STATUS_PRIORITY.filter(status => counts[status] > 0)
  const groupStatus = states[0]!
  const label = states.length === 1
    ? getAgentStatusLabel(groupStatus, t)
    : states.map(status => t(`agentStatus.${status}Count`, { count: counts[status] })).join(' · ')
  let durationMs: number | undefined
  if (!counts.waiting && !counts.running) {
    if (agents.length === 1) durationMs = agents[0]?.elapsedMs
    else if (agents.every(agent => !agent.isLaunchResult && toolResultForCall(agent.toolCall, resultMap))) {
      durationMs = activityDurationMs(toActivitySteps(toolCalls), resultMap)
    }
  }

  return (
    <div className="min-w-0">
      <ToolSummaryButton
        icons={<Bot size={14} strokeWidth={1.75} />}
        label={toolCalls.length === 1 ? t('toolGroup.agentOne') : t('toolGroup.agentMany', { count: toolCalls.length })}
        expanded={expanded}
        onClick={toggleExpanded}
        touch={activityPresentation === 'sheet'}
        durationMs={durationMs}
      >
        <AgentStatusBadge status={groupStatus} label={label} />
      </ToolSummaryButton>

      {expanded && (
        <div className="mt-1 min-w-0 divide-y divide-[var(--color-border)] rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]">
          {agents.map(agent => (
            <AgentCallCard
              key={JSON.stringify([sessionId, agent.toolCall.id, agent.toolCall.toolUseId])}
              {...agent}
              navigationHighlighted={agent.toolCall.id === revealToolMessageId}
              sessionId={sessionId}
              onOpenAgentRun={onOpenAgentRun}
              resolveAgentActivityTarget={resolveAgentActivityTarget}
              resultMap={resultMap}
              childToolCallsByParent={childToolCallsByParent}
              showOpenRun={showOpenRun}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function AgentStatusBadge({
  status,
  label,
}: {
  status: AgentStatus
  label: string
}) {
  const icon = agentStatusIcon(status, 11)
  return (
    <Badge tone={getAgentStatusTone(status)} icon={icon} data-agent-status={status} wrap className="max-w-full">
      <span className="min-w-0 [word-break:normal] [overflow-wrap:anywhere]">{label}</span>
    </Badge>
  )
}

function AgentCallCard({
  sessionId,
  onOpenAgentRun,
  resolveAgentActivityTarget,
  toolCall,
  navigationHighlighted,
  resultMap,
  childToolCallsByParent,
  agentTaskNotification,
  status: agentStatus,
  isLaunchResult,
  elapsedMs,
  showOpenRun = true,
}: {
  sessionId?: string | null
  onOpenAgentRun?: (payload: OpenAgentRunPayload) => void
  resolveAgentActivityTarget?: ResolveAgentActivityTarget
  toolCall: ToolCall
  navigationHighlighted: boolean
  resultMap: ToolResultMap
  childToolCallsByParent: Map<string, ToolCall[]>
  agentTaskNotification?: AgentTaskNotification
  status: AgentStatus
  isLaunchResult: boolean
  elapsedMs?: number
  showOpenRun?: boolean
}) {
  const disclosureKey = disclosureKeyFor(sessionId, 'agent', toolCall.id, toolCall.toolUseId)
  const { expanded, toggleExpanded } = useToolDisclosure(disclosureKey)
  const [previewOpen, setPreviewOpen] = useState(false)
  const t = useTranslation()
  const input = toolCall.input && typeof toolCall.input === 'object'
    ? toolCall.input as Record<string, unknown>
    : {}
  const result = toolResultForCall(toolCall, resultMap)
  const childToolCalls = childToolCallsByParent.get(toolCall.toolUseId) ?? []
  // The timeline no longer carries child tool messages, so a card that has none
  // reads the run from its own endpoint the moment it is expanded. Live cards
  // still stream children in, and those stay the source of truth.
  const activityTarget = useMemo(() => {
    if (!sessionId) return null
    const target = { sessionId, toolUseId: toolCall.toolUseId, taskId: agentTaskNotification?.taskId }
    return resolveAgentActivityTarget ? resolveAgentActivityTarget(target) : target
  }, [agentTaskNotification?.taskId, resolveAgentActivityTarget, sessionId, toolCall.toolUseId])
  const { state: activityState, retry: retryActivity } = useAgentRunActivity({
    enabled: expanded && childToolCalls.length === 0 && activityTarget !== null,
    sessionId: activityTarget?.sessionId,
    toolUseId: activityTarget?.toolUseId,
    taskId: activityTarget?.taskId,
  })
  const lazyActivity = activityState.status === 'ready' ? activityState.activity : null
  // The hook starts in `idle` and only flips to `loading` after paint; without
  // this the expanded panel would flash "No tool activity yet" for one frame.
  const showActivityLoading =
    expanded && childToolCalls.length === 0 && activityTarget !== null &&
    lazyActivity === null && activityState.status !== 'error'
  const status = agentStatus === 'starting' && lazyActivity?.toolCalls.length ? 'running' : agentStatus
  const statusLabel = getAgentStatusLabel(status, t)
  const taskSummary = agentTaskNotification?.summary?.trim() || ''
  const taskResult = agentTaskNotification?.result?.trim() || ''
  const errorText = status === 'failed'
    ? taskSummary || (result?.isError ? getAgentErrorSummary(result.content) : '') || taskResult
    : ''
  const fullOutputText =
    result && !result.isError && !isLaunchResult && !isAgentLifecycleResult(result.content)
      ? extractAgentDisplayText(result.content).trim()
      : ''
  const previewText = status === 'done' || status === 'stopped'
    ? taskResult || fullOutputText || taskSummary
    : ''
  const outputSummary = previewText ? getAgentOutputSummary(previewText) : ''
  const recentToolCalls = status === 'running' || status === 'done' ? childToolCalls.slice(-2) : []
  const description = typeof input.description === 'string' ? input.description : ''
  const openRunTitle = description.trim() || 'Agent'
  const canOpenRun = showOpenRun && activityTarget !== null && !!sessionId && !!toolCall.toolUseId

  const subagentType = typeof input.subagent_type === 'string' && input.subagent_type.trim()
    ? input.subagent_type.trim()
    : 'Agent'
  const usage = agentTaskNotification?.usage
  const toolUseCount = usage?.toolUses ?? (childToolCalls.length || undefined)
  const stats = [
    typeof toolUseCount === 'number' ? t('agentStatus.toolUses', { count: toolUseCount }) : '',
    typeof elapsedMs === 'number' ? formatDuration(elapsedMs) : '',
  ].filter(Boolean).join(' · ')

  return (
    <div
      data-agent-call-layout="row"
      data-agent-status={status}
      data-chat-anchor-id={toolCall.id}
      data-tool-use-id={toolCall.parentToolUseId ? undefined : toolCall.toolUseId}
      data-tool-call-chrome="card"
      className={navigationHighlighted ? 'chat-tool-navigation-target' : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        {/* The avatar carries the row's state — blue while it works, green when
            done, red on failure — so a group of five does not stack five pills
            under the header's own. Its name is the state, for screen readers. */}
        <span
          role="img"
          aria-label={statusLabel}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] ${AGENT_AVATAR_TONE[status]}`}
        >
          {agentStatusIcon(status, 16)}
        </span>
        <div className="min-w-0 flex-[1_1_12rem]">
          <div className="flex flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
            <span className="min-w-0 text-[13px] font-medium text-[var(--color-text-primary)]">
              {description || t('agentStatus.resultTitle')}
            </span>
            <span className="min-w-0 font-mono text-[11px] text-[var(--color-text-tertiary)]">{subagentType}</span>
          </div>
          {!expanded && outputSummary && (
            <div className="mt-0.5 truncate text-[12px] text-[var(--color-text-tertiary)]" title={outputSummary}>
              {outputSummary}
            </div>
          )}
          {!expanded && !outputSummary && recentToolCalls.length > 0 && (
            <div className="mt-0.5 space-y-0.5">
              {recentToolCalls.map((recentToolCall) => (
                <div
                  key={recentToolCall.id}
                  className="truncate text-[12px] text-[var(--color-text-tertiary)]"
                >
                  {formatRecentToolUseSummary(recentToolCall, resultMap, t)}
                </div>
              ))}
            </div>
          )}
          {!expanded && status === 'failed' && (
            <div className="mt-0.5 truncate text-[12px] text-[var(--color-error)]">
              {errorText || statusLabel}
            </div>
          )}
          {!expanded && (status === 'waiting' || (status === 'stopped' && !outputSummary)) && (
            <div className="mt-0.5 text-[12px] text-[var(--color-text-secondary)]">
              {statusLabel}
            </div>
          )}
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {stats ? (
            <span className="min-w-0 flex-[1_1_6rem] font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
              {stats}
            </span>
          ) : null}
          {outputSummary && (
            <Button
              variant="secondary"
              size="sm"
              onClick={(event) => {
                event.stopPropagation()
                setPreviewOpen(true)
              }}
              className="shrink-0"
            >
              {t('agentStatus.viewResult')}
            </Button>
          )}
          {canOpenRun && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('toolGroup.openRunNamed', { title: openRunTitle })}
              onClick={(event) => {
                event.stopPropagation()
                if (onOpenAgentRun) {
                  onOpenAgentRun({
                    sessionId,
                    toolUseId: toolCall.toolUseId,
                    title: openRunTitle,
                  })
                  return
                }
                useTabStore.getState().openSubagentTab(sessionId, toolCall.toolUseId, openRunTitle)
              }}
              className="shrink-0"
            >
              {t('toolGroup.openRun')}
            </Button>
          )}
          <IconButton
            size="sm"
            tone="muted"
            onClick={toggleExpanded}
            data-chat-disclosure="true"
            label={t(expanded ? 'toolGroup.collapseAgent' : 'toolGroup.expandAgent')}
            showTooltip={false}
            aria-expanded={expanded}
            icon={(
              <ChevronDown
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className={`transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              />
            )}
          />
        </div>
      </div>

      {expanded && (
        <div className="pb-2.5 pl-[52px] pr-3">
          {errorText && (
            <div className="mb-2 rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3 py-2 text-[12px] text-[var(--color-on-error-container)]">
              {errorText}
            </div>
          )}
          {childToolCalls.length > 0 ? (
            <ToolTimeline>
              {childToolCalls.map((childToolCall) => (
                <ToolCallTree
                  key={childToolCall.id}
                  disclosureScope={disclosureKey}
                  toolCall={childToolCall}
                  resultMap={resultMap}
                  childToolCallsByParent={childToolCallsByParent}
                  compact
                  chrome="row"
                />
              ))}
            </ToolTimeline>
          ) : showActivityLoading ? (
            <div
              data-testid="agent-call-activity-loading"
              className="py-1 text-[12px] text-[var(--color-text-tertiary)]"
            >
              {t('agentActivity.loading')}
            </div>
          ) : activityState.status === 'error' ? (
            <div
              data-testid="agent-call-activity-error"
              className="flex items-center gap-2 py-1 text-[12px] text-[var(--color-text-tertiary)]"
            >
              <span>{t('agentActivity.failed')}</span>
              <Button variant="ghost" size="sm" onClick={retryActivity}>
                {t('agentActivity.retry')}
              </Button>
            </div>
          ) : lazyActivity && (lazyActivity.toolCalls.length > 0 || lazyActivity.unmatchedResults.length > 0) ? (
            <div data-testid="agent-call-activity">
              <ToolTimeline>
                {lazyActivity.toolCalls.map((childToolCall) => (
                  <ToolCallTree
                    key={childToolCall.id}
                    disclosureScope={disclosureKey}
                    toolCall={childToolCall}
                    resultMap={lazyActivity.resultMap}
                    childToolCallsByParent={lazyActivity.childToolCallsByParent}
                    compact
                    chrome="row"
                  />
                ))}
              </ToolTimeline>
              {lazyActivity.unmatchedResults.map(receipt => (
                <ToolResultBlock
                  key={receipt.id}
                  content={receipt.content}
                  isError={receipt.isError}
                  disclosureKey={disclosureKeyFor(disclosureKey, 'tool_result', receipt.id, receipt.toolUseId)}
                />
              ))}
              {lazyActivity.truncated && (
                <div className="py-1 pl-[30px] text-[12px] text-[var(--color-text-tertiary)]">
                  {t('agentActivity.truncated')}
                </div>
              )}
            </div>
          ) : outputSummary ? (
            <div className="py-1 text-[12px] text-[var(--color-text-tertiary)]">
              {t('agentStatus.noActivity')}
            </div>
          ) : (
            <div className="py-1 text-[12px] text-[var(--color-text-tertiary)]">
              {status === 'starting' ? t('agentStatus.starting') : t('agentStatus.noActivity')}
            </div>
          )}
        </div>
      )}
      <Modal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title={description || t('agentStatus.resultTitle')}
        width={900}
      >
        <div className="max-h-[70vh] overflow-y-auto">
          <MarkdownRenderer content={previewText || errorText} />
        </div>
      </Modal>
    </div>
  )
}

const AGENT_AVATAR_TONE: Record<AgentStatus, string> = {
  waiting: 'bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]',
  starting: 'bg-[var(--color-info-container)] text-[var(--color-on-info-container)]',
  running: 'bg-[var(--color-info-container)] text-[var(--color-on-info-container)]',
  done: 'bg-[var(--color-success-container)] text-[var(--color-on-success-container)]',
  failed: 'bg-[var(--color-error-container)] text-[var(--color-on-error-container)]',
  stopped: 'bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]',
}

function ToolCallTree({
  disclosureScope,
  toolCall,
  resultMap,
  childToolCallsByParent,
  compact = false,
  chrome = 'card',
}: {
  disclosureScope?: string
  toolCall: ToolCall
  resultMap: ToolResultMap
  childToolCallsByParent: Map<string, ToolCall[]>
  compact?: boolean
  chrome?: ToolCallChrome
}) {
  const result = toolResultForCall(toolCall, resultMap)
  const childToolCalls = childToolCallsByParent.get(toolCall.toolUseId) ?? []
  const isRow = chrome === 'row'

  return (
    <div className={!isRow && compact ? 'space-y-1' : ''}>
      <ToolCallBlock
        disclosureKey={disclosureKeyFor(disclosureScope, 'tool_use', toolCall.id, toolCall.toolUseId)}
        toolName={toolCall.toolName}
        input={toolCall.input}
        result={result ? { content: result.content, isError: result.isError } : null}
        compact={compact}
        chrome={chrome}
        isPending={toolCall.isPending}
        status={toolCall.status}
        partialInput={toolCall.partialInput}
        durationMs={toolCallDurationMs(toolCall, result)}
        toolUseId={toolCall.parentToolUseId ? undefined : toolCall.toolUseId}
      />
      {childToolCalls.length > 0 && (isRow ? (
        <ToolTimeline className="ml-[30px]">
          {childToolCalls.map((childToolCall) => (
            <ToolCallTree
              key={childToolCall.id}
              disclosureScope={disclosureScope}
              toolCall={childToolCall}
              resultMap={resultMap}
              childToolCallsByParent={childToolCallsByParent}
              compact
              chrome={chrome}
            />
          ))}
        </ToolTimeline>
      ) : (
        <div className={`${compact ? 'ml-4' : 'mb-2 ml-6'} space-y-1 border-l border-[var(--color-border)] pl-3`}>
          {childToolCalls.map((childToolCall) => (
            <ToolCallTree
              key={childToolCall.id}
              disclosureScope={disclosureScope}
              toolCall={childToolCall}
              resultMap={resultMap}
              childToolCallsByParent={childToolCallsByParent}
              compact
              chrome={chrome}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

function groupMemorySteps(
  steps: ActivityStep[],
  resultMap: ToolResultMap,
  projects: MemoryProject[] | undefined,
) {
  const filesByPath = new Map<string, MemoryToolFile>()
  const calls = new Set<ToolCall>()

  for (const step of steps) {
    if (step.kind !== 'tool') continue
    const { toolCall } = step
    if (toolCall.isPending) continue
    const write = isMemoryWriteTool(toolCall.toolName)
    if (!write && toolCall.toolName !== 'Read') continue
    const path = getToolFilePath(toolCall.input)
    if (!path) continue
    const key = normalizedMemoryPath(path)
    if (!isMemoryMarkdownPath(key, projects)) continue
    calls.add(toolCall)

    let file = filesByPath.get(key)
    if (!file) {
      file = { path, label: memoryFileLabel(path) }
      filesByPath.set(key, file)
    }

    // Keep every call in the timeline. Only a matching success can update
    // the preview, and a later read cannot replace a confirmed write.
    const result = toolResultForCall(toolCall, resultMap)
    if (!toolCall.toolUseId?.trim() || result?.isError !== false || result.toolUseId !== toolCall.toolUseId) continue
    if (file.action === 'saved' && !write) continue
    const preview = extractMemoryPreview(result.content)
    file.action = write ? 'saved' : 'referenced'
    file.lineHint = preview.lineHint
    file.preview = preview.text
  }

  if (filesByPath.size === 0) return null
  const files = [...filesByPath.values()]
  return {
    activity: {
      confirmed: files.filter(file => file.action),
      unconfirmed: files.filter(file => !file.action),
    },
    calls: [...calls],
    regularSteps: steps.filter(step => step.kind === 'thinking' || !calls.has(step.toolCall)),
  }
}

function isMemoryWriteTool(toolName: string): boolean {
  return toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit'
}

function getToolFilePath(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const record = input as Record<string, unknown>
  const filePath = record.file_path ?? record.filePath ?? record.path
  return typeof filePath === 'string' ? filePath : null
}

function normalizedMemoryPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized
}

function isMemoryMarkdownPath(path: string, projects: MemoryProject[] | undefined): boolean {
  if (!path.endsWith('.md') || !isRootedLocalPath(path) || /(?:^|\/)\.\.?(?:\/|$)/.test(path)) return false
  // Legacy roots remain recognizable in history. Once the connection lists
  // its managed directories, another project's matching suffix is insufficient.
  if (/\/(?:\.codex|\.claude)\/memory\//.test(path)) return true
  if (projects === undefined) return /\/projects\/[^/]+\/memory\//.test(path)
  return projects.some(project => {
    const root = normalizedMemoryPath(project.memoryDir).replace(/\/+$/, '')
    return root.length > 0 && path.startsWith(root + '/')
  })
}

function memoryFileLabel(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.split('/').pop() || normalized
}

function extractMemoryPreview(content: unknown): { text?: string; lineHint?: string } {
  const raw = extractTextContent(content)
  if (!raw) return {}
  const lineHint = extractLineHint(raw)
  const lines = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+\s*/, '').trim())
    .filter(Boolean)

  let inFrontmatter = false
  for (const line of lines) {
    if (line === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter) continue
    const normalized = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim()
    if (!normalized || normalized === '---') continue
    if (/^(file|lines?|total)\b/i.test(normalized)) continue
    return {
      text: normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized,
      lineHint,
    }
  }
  return { lineHint }
}

function extractLineHint(text: string): string | undefined {
  const match = text.match(/(\d+)\s+lines?\b/i) ?? text.match(/(\d+)\s+行/)
  return match?.[1] ? `${match[1]} lines` : undefined
}

const AGENT_STATUS_PRIORITY = ['waiting', 'failed', 'running', 'stopped', 'done'] as const
type AgentStatus = 'starting' | typeof AGENT_STATUS_PRIORITY[number]
type AgentTaskStatus = AgentTaskNotification['status'] | BackgroundAgentTask['status']

function agentStatusIcon(status: AgentStatus, size: number) {
  if (status === 'running' || status === 'starting') return <Spinner size={size} />
  const Icon = { waiting: CirclePause, failed: CircleX, stopped: CircleStop, done: Check }[status]
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
}

function getAgentStatus({
  result,
  isLaunchResult,
  stopped,
  awaiting,
  childCount,
  taskStatus,
}: {
  result?: ToolResult
  isLaunchResult: boolean
  stopped: boolean
  awaiting: boolean
  childCount: number
  taskStatus?: AgentTaskStatus
}): AgentStatus {
  if (taskStatus === 'failed') return 'failed'
  if (taskStatus === 'stopped') return 'stopped'
  if (taskStatus === 'completed') return 'done'
  if (result?.isError) return 'failed'
  if (taskStatus !== 'running') {
    if (result && !isLaunchResult) return 'done'
    if (!result && stopped) return 'stopped'
  }
  if (awaiting) return 'waiting'
  if (taskStatus === 'running' || childCount > 0 || isLaunchResult) return 'running'
  return 'starting'
}

function getAgentStatusLabel(
  status: AgentStatus,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  switch (status) {
    case 'waiting':
      return t('permission.awaitingApproval')
    case 'failed':
      return t('agentStatus.failed')
    case 'stopped':
      return t('agentStatus.stopped')
    case 'done':
      return t('agentStatus.done')
    case 'running':
      return t('agentStatus.running')
    case 'starting':
    default:
      return t('agentStatus.starting')
  }
}

function getAgentStatusTone(status: AgentStatus): Tone {
  switch (status) {
    case 'waiting':
      return 'warning'
    case 'failed':
      return 'danger'
    case 'done':
      return 'success'
    case 'running':
    case 'starting':
      return 'info'
    case 'stopped':
    default:
      return 'neutral'
  }
}

/**
 * One line per recent child call under a collapsed agent row: verb, target and
 * state, in the interface language — `读取 · example.ts · 完成`.
 */
function formatRecentToolUseSummary(
  toolCall: ToolCall,
  resultMap: ToolResultMap,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  const input = toolCall.input && typeof toolCall.input === 'object'
    ? toolCall.input as Record<string, unknown>
    : {}
  const result = toolResultForCall(toolCall, resultMap)
  const state = result
    ? t(result.isError ? 'agentStatus.failed' : 'agentStatus.done')
    : t(toolCall.status === 'stopped' ? 'agentStatus.stopped' : 'agentStatus.running')
  const str = (value: unknown) => (typeof value === 'string' ? value : '')

  let target = ''
  switch (toolCall.toolName) {
    case 'Bash':
    case 'PowerShell':
      target = str(input.command)
      break
    case 'Read':
    case 'Edit':
    case 'Write':
      target = str(input.file_path).split(/[/\\]/).pop() || ''
      break
    case 'Glob':
    case 'Grep':
      target = str(input.pattern)
      break
    case 'Agent':
      target = str(input.description)
      break
    default:
      break
  }
  return [toolVerb(toolCall.toolName, t), target, state].filter(Boolean).join(' · ')
}

function getAgentErrorSummary(content: unknown): string {
  const record = content && typeof content === 'object' ? content as Record<string, unknown> : null
  const reason = record && (getStringField(record, 'error') || getStringField(record, 'message'))
  const text = (reason || extractTextContent(content)).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (text.includes(`Agent type 'Explore' not found`)) {
    return 'Explore agent unavailable in this session'
  }
  return text.length > 120 ? `${text.slice(0, 120)}...` : text
}

function getAgentOutputSummary(content: string): string {
  const text = content.replace(/\s+\n/g, '\n').trim()
  if (!text) return ''
  return text.length > 220 ? `${text.slice(0, 220)}...` : text
}

function extractAgentDisplayText(content: unknown): string {
  return stripAgentResultMetadata(formatAgentStructuredResult(content) || extractTextContent(content))
}

function formatAgentStructuredResult(content: unknown): string {
  const structured = parseStructuredAgentContent(content)
  if (!structured || Array.isArray(structured)) return ''

  const results = structured.results
  if (!Array.isArray(results) || results.length === 0) return ''

  const items = results
    .map((result, index) => formatAgentStructuredResultItem(result, index))
    .filter(Boolean)

  return items.join('\n')
}

function parseStructuredAgentContent(content: unknown): Record<string, unknown> | unknown[] | null {
  if (typeof content === 'string') {
    return parseStructuredAgentText(content)
  }

  if (Array.isArray(content)) {
    return parseStructuredAgentText(extractTextContent(content))
  }

  if (content && typeof content === 'object') {
    if ('results' in content) return content as Record<string, unknown>

    const extracted = extractTextContent(content)
    return extracted ? parseStructuredAgentText(extracted) : null
  }

  return null
}

function parseStructuredAgentText(text: string): Record<string, unknown> | unknown[] | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> | unknown[] : null
  } catch {
    return null
  }
}

function formatAgentStructuredResultItem(result: unknown, index: number): string {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    const text = extractTextContent(result).trim()
    return text ? `${index + 1}. ${text}` : ''
  }

  const record = result as Record<string, unknown>
  const location = formatAgentResultLocation(record)
  const context = getStringField(record, 'context')
  const snippet = getStringField(record, 'snippet')
  const message = getStringField(record, 'message') || getStringField(record, 'text') || getStringField(record, 'summary')
  const nestedItems = Array.isArray(record.items) ? record.items : []

  if (nestedItems.length > 0) {
    const label = getStringField(record, 'risk') || getStringField(record, 'title') || message || 'Grouped results'
    const lines = [`${index + 1}. ${formatAgentGroupLabel(label)}`]
    if (context) lines.push(`   - ${context}`)
    if (snippet) lines.push(`   - ${snippet}`)

    nestedItems
      .map(formatAgentStructuredNestedItem)
      .filter(Boolean)
      .forEach((item) => {
        lines.push(
          item
            .split('\n')
            .map((line, lineIndex) => `${lineIndex === 0 ? '   - ' : '     '}${line}`)
            .join('\n'),
        )
      })

    return lines.join('\n')
  }

  const lines = [`${index + 1}. ${location ? formatInlineCode(location) : 'Result'}`]

  if (message) lines.push(`   - ${message}`)
  if (context) lines.push(`   - ${context}`)
  if (snippet) lines.push(`   - ${snippet}`)

  return lines.join('\n')
}

function formatAgentStructuredNestedItem(item: unknown): string {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return extractTextContent(item).trim()
  }

  const record = item as Record<string, unknown>
  const location = formatAgentResultLocation(record)
  const context = getStringField(record, 'context')
  const snippet = getStringField(record, 'snippet')
  const message = getStringField(record, 'message') || getStringField(record, 'text') || getStringField(record, 'summary')
  const headingParts = [location ? formatInlineCode(location) : '', message].filter(Boolean)
  const lines = [headingParts.join(' - ') || 'Result']

  if (context) lines.push(context)
  if (snippet) lines.push(snippet)

  return lines.join('\n')
}

function formatAgentGroupLabel(label: string): string {
  const normalized = label.trim()
  if (!normalized) return 'Grouped results'
  return `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
}

function formatAgentResultLocation(record: Record<string, unknown>): string {
  const file = getStringField(record, 'file')
  if (!file) return ''
  const line = typeof record.line === 'number' ? record.line : null
  return line !== null ? `${file}:${line}` : file
}

function getStringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value.trim() : ''
}

function formatInlineCode(value: string): string {
  let delimiter = '`'
  for (const run of value.match(/`+/g) ?? []) {
    if (run.length >= delimiter.length) delimiter = run + '`'
  }
  const padding = value.startsWith('`') || value.endsWith('`') ? ' ' : ''
  return `${delimiter}${padding}${value}${padding}${delimiter}`
}

function stripAgentResultMetadata(text: string): string {
  return text
    .replace(/^\s*agentId:.*(?:\r?\n)?/gm, '')
    .replace(/<usage>[\s\S]*?<\/usage>/g, '')
    .replace(/^\s*(?:total_tokens|tool_uses|duration_ms):\s*\d+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isAgentLaunchResult(content: unknown): boolean {
  const text = extractTextContent(content).trim()
  if (!text) return false

  return (
    text.startsWith('Async agent launched successfully.') ||
    text.startsWith('Remote agent launched in CCR.') ||
    (text.startsWith('Spawned successfully.') &&
      text.includes('The agent is now running and will receive instructions via mailbox.')) ||
    text.includes('The agent is working in the background. You will be notified automatically when it completes.') ||
    text.includes('The agent is running remotely. You will be notified automatically when it completes.')
  )
}

/**
 * Check if agent result content is a lifecycle notification (shutdown, terminated, etc.)
 * rather than actual agent output. These should not be shown to the user as results.
 */
function isAgentLifecycleResult(content: unknown): boolean {
  const text = extractTextContent(content).trim()
  if (!text) return false
  // Detect JSON lifecycle messages: shutdown_approved, shutdown_rejected, teammate_terminated
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (typeof parsed.type === 'string' && AGENT_LIFECYCLE_TYPES.has(parsed.type)) {
        return true
      }
    } catch {
      // Not valid JSON, not a lifecycle message
    }
  }
  return false
}

function extractTextContent(content: unknown): string {
  // Completed Agent results carry the prompt and usage alongside the reply.
  // Only the reply belongs in the agent summary and its result dialog.
  if (
    content && typeof content === 'object' && 'agentId' in content &&
    'status' in content && content.status === 'completed' &&
    'content' in content && Array.isArray(content.content)
  ) {
    return toolResultText(content.content, 0)
  }
  return toolResultText(content, 0)
}
