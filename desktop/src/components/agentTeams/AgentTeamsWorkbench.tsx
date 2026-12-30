import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { ChevronLeft, ChevronRight, Clock, Pause, Play, Radio, Timer, X, type LucideIcon } from 'lucide-react'
import { Badge, StatusDot, type Tone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { IconButton } from '@/components/ui/IconButton'
import { LoadingState } from '@/components/ui/LoadingState'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { useElementWidth } from '@/hooks/useElementWidth'
import { isTouchH5Document } from '@/lib/touchH5'
import { connectionSignal } from '../../api/connectionLifetime'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useChatStore } from '../../stores/chatStore'
import { teamIdentityKey, useTeamStore } from '../../stores/teamStore'
import { useTabStore, type TabLifetime } from '../../stores/tabStore'
import type {
  TeamMember,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTask,
  TeamWorkbenchTimeline,
} from '../../types/team'
import { AgentTeamsCanvas } from './AgentTeamsCanvas'
import { AgentTeamsCommunicationFeed, type FeedPosition } from './AgentTeamsCommunicationFeed'
import { AgentTeamsHandoff, useTeamHandoffs, type OpenHandoffTask } from './AgentTeamsHandoff'
import { AgentTeamsMemberInspector } from './AgentTeamsMemberInspector'
import type { TranscriptPosition } from './useTranscriptFind'
import { handoffMember, timestampMs as timestamp } from './teamHandoffModel'
import {
  getMemberWorkState,
  getWorkbenchPhase,
  getWorkbenchRoster,
  getWorkbenchTaskState,
  inferTaskOwner,
  snapshotWithHistoricalMembers,
  type MemberWorkState,
  type WorkbenchPhase,
  type WorkbenchTaskState,
} from './agentTeamsModel'

type TranslationFn = ReturnType<typeof useTranslation>

// Each open tab owns one run's reading position. Closing the tab drops the key.
const tabReaders = new WeakMap<TabLifetime, {
  owner: AbortSignal
  run: string
  open: boolean
  position: { current: FeedPosition | null }
}>()

const REPLAY_SPEEDS = (['0.5', '1', '2', '4'] as const).map(value => ({ value, label: `${value}×` }))
const REPLAY_FALLBACK_FRAME_MS = 720
const MESSAGE_FLIGHT_MS = 1500
const SPLIT_WIDTH = 400 + 360 + 2 * 16 // Communication, task details and gutters.

function formatDuration(valueMs: number): string {
  const seconds = Math.max(0, Math.round(valueMs / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  if (hours > 0) {
    return [hours, minutes, rest].map((part) => String(part).padStart(2, '0')).join(':')
  }
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

function formatClock(value: string | undefined): string {
  const time = timestamp(value)
  if (time === null) return '--:--:--'
  return new Date(time).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function recordLabel(
  source: TeamWorkbenchTimeline['source'],
  latest: TeamWorkbenchSnapshot | undefined,
): TranslationKey | undefined {
  if (source === 'transcript') return 'agentTeams.read.reconstructed'
  if (latest?.deletedAt) return 'agentTeams.read.archived'
  if (source === 'archive') return 'agentTeams.read.saved'
  switch (latest?.native?.state) {
    case 'stopped': return 'agentTeams.member.stopped'
    case 'observed': return 'agentTeams.read.observed'
    case 'unknown': return 'agentTeams.read.unknown'
  }
}

function replayFrameDelay(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  speed: number,
): number {
  const currentTime = timestamp(snapshots[selectedIndex]?.generatedAt)
  const nextTime = timestamp(snapshots[selectedIndex + 1]?.generatedAt)
  const sourceDelay = currentTime !== null && nextTime !== null && nextTime > currentTime
    ? nextTime - currentTime
    : REPLAY_FALLBACK_FRAME_MS
  return Math.max(16, sourceDelay / speed)
}

function phaseLabel(phase: WorkbenchPhase, t: TranslationFn): string {
  if (phase === 'running') return t('agentTeams.stats.executionPhase')
  return t(`agentTeams.phase.${phase}` as TranslationKey)
}

function stateCounts(snapshot: TeamWorkbenchSnapshot) {
  const tasksById = new Map(snapshot.tasks.map((task) => [task.id, task]))
  const counts: Record<WorkbenchTaskState, number> = {
    blocked: 0,
    open: 0,
    running: 0,
    completed: 0,
  }
  for (const task of snapshot.tasks) counts[getWorkbenchTaskState(task, tasksById)] += 1
  return counts
}

const MEMBER_STATES: MemberWorkState[] = ['error', 'stopped', 'retrying', 'restarting', 'working', 'idle', 'exited']
const MEMBER_DOTS: Partial<Record<MemberWorkState, Tone>> = {
  error: 'danger',
  stopped: 'neutral',
  retrying: 'warning',
  restarting: 'info',
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex w-full min-w-0 items-baseline gap-x-3">
      <span aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap @min-[600px]:gap-x-3">
        {children}
      </div>
    </div>
  )
}

function TimelineStat({ label, value, icon: Icon }: { label: string; value: string; icon: LucideIcon }) {
  return (
    <span className="flex items-center justify-between gap-1 whitespace-nowrap text-xs @min-[960px]:gap-2" title={label}>
      <Icon aria-hidden="true" size={13} strokeWidth={1.75} className="text-[var(--color-text-secondary)] @min-[960px]:hidden" />
      <span className="text-[var(--color-text-secondary)] @max-[960px]:sr-only">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </span>
  )
}

/**
 * The full Agent Teams surface. The snapshot stream is the only source of
 * truth for both live mode and replay; replay merely moves the cursor through
 * that same stream, so the canvas, counters, member history and communication
 * feed cannot drift into different stories.
 */
export function AgentTeamsWorkbench({ sessionId, tabView }: { sessionId: string; tabView?: TabLifetime }) {
  const timeline = useTeamStore((state) => state.workbenchesBySession[sessionId])
  // Seeking can reach frames without a run ID. Scope local state to the latest
  // team, falling back to the lead session and name for unidentified teams.
  const team = timeline?.snapshots.at(-1)?.team
  const runKey = JSON.stringify([sessionId, team?.name, team && teamIdentityKey(team)])
  return <WorkbenchRun key={runKey} sessionId={sessionId} timeline={timeline} run={runKey} tabView={tabView} />
}

function WorkbenchRun({ sessionId, timeline, run, tabView }: {
  sessionId: string
  timeline: TeamWorkbenchTimeline | undefined
  run: string
  tabView?: TabLifetime
}) {
  const t = useTranslation()
  const historyIndex = useTeamStore(
    (state) => state.workbenchHistoryIndexBySession[sessionId] ?? null,
  )
  const setHistoryIndex = useTeamStore((state) => state.setWorkbenchHistoryIndex)
  const fetchTeamForSession = useTeamStore((state) => state.fetchTeamForSession)
  const retry = () => void fetchTeamForSession(sessionId, { force: true, explicit: true })
  const openMemberSession = useTeamStore((state) => state.openMemberSession)
  const leadIsStreaming = useChatStore(
    (state) => (state.sessions[sessionId]?.chatState ?? 'idle') !== 'idle',
  )
  const [initialReader] = useState(() => {
    const saved = tabView && tabReaders.get(tabView)
    return saved && !saved.owner.aborted && saved.run === run ? saved : undefined
  })
  const feedPosition = useRef<FeedPosition | null>(initialReader?.position.current ?? null)
  const [communicationOpen, setCommunicationOpen] = useState(initialReader?.open ?? false)
  const [memberSelection, setMemberSelection] = useState<{ agentId: string; target?: { messageId: string } } | null>(null)
  const selectedMemberId = memberSelection?.agentId ?? null
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [measureWorkbench, width] = useElementWidth<HTMLElement>()
  const singlePanel = communicationOpen && width !== null && width < SPLIT_WIDTH
  const taskTrigger = useRef<HTMLButtonElement | null>(null)
  const memberTrigger = useRef<HTMLButtonElement | null>(null)
  const taskClose = useRef<HTMLButtonElement>(null)
  const rail = useRef<HTMLButtonElement>(null)
  const pane = useRef<HTMLElement>(null)
  const feedClose = useRef<HTMLButtonElement>(null)
  const paneWasOpen = useRef(false)
  const historyAction = useRef<HTMLButtonElement>(null)
  const focusHistoryAction = useRef(false)
  const [replaySpeed, setReplaySpeed] = useState<(typeof REPLAY_SPEEDS)[number]['value']>('1')
  const [playing, setPlaying] = useState(false)
  const [messageFlightQueue, setMessageFlightQueue] = useState<string[]>([])
  const [feedFocusedTaskId, setFeedFocusedTaskId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const seenMessageIdsRef = useRef<Set<string> | null>(null)

  const snapshots = timeline?.snapshots ?? []
  const latestIndex = snapshots.length - 1
  const latestSnapshot = snapshots[latestIndex]
  const sourceLabel = recordLabel(timeline?.source, latestSnapshot)
  const canFollowLive = !sourceLabel && !timeline?.error
  const viewingLatest = historyIndex === null
  const followingLive = viewingLatest && canFollowLive && !!latestSnapshot
  // A failed refresh makes the latest frame read-only without entering replay.
  const memberPositions = useMemo(() => new Map<string, TranscriptPosition>(), [viewingLatest])
  const selectedIndex = viewingLatest
    ? latestIndex
    : Math.max(0, Math.min(latestIndex, historyIndex))
  const snapshot = useMemo(
    () => snapshotWithHistoricalMembers(snapshots, selectedIndex),
    [selectedIndex, snapshots],
  )
  const previousSnapshot = useMemo(
    () => snapshotWithHistoricalMembers(snapshots, selectedIndex - 1),
    [selectedIndex, snapshots],
  )
  const selectedTask = snapshot?.tasks.find(task => task.id === selectedTaskId)
  const selectedMember = selectedMemberId
    ? snapshot?.team.members.find(member => member.agentId === selectedMemberId)
    : undefined
  const inspectingMember = Boolean(selectedMember)
  useLayoutEffect(() => {
    if (!tabView) return
    tabReaders.set(tabView, {
      owner: connectionSignal(),
      run,
      open: communicationOpen && !inspectingMember,
      position: feedPosition,
    })
  }, [communicationOpen, inspectingMember, run, tabView])

  // Only an explicit mode change replaces the button that held focus.
  useLayoutEffect(() => {
    if (!focusHistoryAction.current) return
    focusHistoryAction.current = false
    historyAction.current?.focus({ preventScroll: true })
  }, [historyIndex])

  // Seeking past task creation can remount the detail while the slider has focus.
  useLayoutEffect(() => {
    taskClose.current?.focus({ preventScroll: true })
  }, [selectedTaskId])

  useLayoutEffect(() => {
    if (communicationOpen) {
      // The inspector's first action returns to the feed.
      const action = inspectingMember ? pane.current?.querySelector('button') : feedClose.current
      if (!pane.current?.contains(document.activeElement)) action?.focus({ preventScroll: true })
    } else if (paneWasOpen.current) {
      const trigger = memberTrigger.current?.isConnected ? memberTrigger.current : rail.current
      const target = taskClose.current ?? trigger
      target?.focus({ preventScroll: true })
      memberTrigger.current = null
    }
    paneWasOpen.current = communicationOpen
  }, [communicationOpen, inspectingMember, selectedMemberId, singlePanel])

  useEffect(() => {
    if (!followingLive) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [followingLive])

  const visibleMessageIds = useMemo(
    () => snapshot?.messages.map(message => message.id) ?? [],
    [snapshot?.messages],
  )
  useEffect(() => {
    const current = new Set(visibleMessageIds)
    const previous = seenMessageIdsRef.current
    seenMessageIdsRef.current = current
    if (previous === null) return

    const movedBackward = Array.from(previous).some(id => !current.has(id))
    const added = visibleMessageIds.filter(id => !previous.has(id))
    setMessageFlightQueue(queue => {
      const retained = movedBackward ? [] : queue.filter(id => current.has(id))
      const known = new Set(retained)
      return [...retained, ...added.filter(id => !known.has(id))]
    })
  }, [visibleMessageIds])

  const activeMessageId = messageFlightQueue[0] ?? null
  useEffect(() => {
    if (!activeMessageId) return
    const timer = window.setTimeout(() => {
      setMessageFlightQueue(queue => (
        queue[0] === activeMessageId ? queue.slice(1) : queue.filter(id => id !== activeMessageId)
      ))
    }, MESSAGE_FLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [activeMessageId])

  useEffect(() => {
    if (!playing) return
    if (timeline?.historyEvicted || latestIndex <= 0 || selectedIndex >= latestIndex) {
      setPlaying(false)
      return
    }
    const timer = window.setTimeout(() => {
      setHistoryIndex(sessionId, selectedIndex + 1)
    }, replayFrameDelay(snapshots, selectedIndex, Number(replaySpeed)))
    return () => window.clearTimeout(timer)
  }, [latestIndex, playing, replaySpeed, selectedIndex, sessionId, setHistoryIndex, snapshots, timeline?.historyEvicted])

  useEffect(() => {
    if (followingLive) setPlaying(false)
  }, [followingLive])

  if (!snapshot) {
    return (
      <section
        aria-label={t('agentTeams.title')}
        className="flex h-full min-h-0 items-center justify-center bg-[var(--color-surface)] p-8 text-sm text-[var(--color-text-tertiary)]"
      >
        {!timeline || timeline.loading ? (
          <LoadingState label={t('agentTeams.loading')} />
        ) : timeline.error ? (
          <ErrorState title={t('agentTeams.read.failed')} tone="strong" onRetry={retry} retryLabel={t('common.retry')} />
        ) : (
          <EmptyState title={t('agentTeams.read.empty')} action={{ label: t('agentTeams.read.check'), onClick: retry }} />
        )}
      </section>
    )
  }

  const phase = getWorkbenchPhase(snapshot)
  const counts = stateCounts(snapshot)
  const startTime = timestamp(snapshot.team.createdAt) ?? timestamp(snapshots[0]?.generatedAt) ?? now
  const cursorTime = timestamp(snapshot.generatedAt) ?? startTime
  const endTime = timestamp(latestSnapshot?.deletedAt) ?? timestamp(latestSnapshot?.generatedAt) ?? now
  const elapsed = followingLive ? now - startTime : cursorTime - startTime
  const totalElapsed = Math.max(0, endTime - startTime)
  // Removed teammates stay on the canvas for transcript access. Only the
  // selected frame's roster reports activity; a final frame archives everyone.
  const { workers } = getWorkbenchRoster(snapshot.team)
  const currentIds = new Set(snapshots[selectedIndex]!.team.members.map(member => member.agentId))
  const memberCounts = new Map<MemberWorkState, number>()
  for (const worker of workers) {
    if (!snapshot.deletedAt && !currentIds.has(worker.agentId)) continue
    const state = snapshot.deletedAt ? 'exited' : getMemberWorkState(worker)
    memberCounts.set(state, (memberCounts.get(state) ?? 0) + 1)
  }
  const selectedMemberIsLead = Boolean(
    selectedMember && selectedMember.agentId === snapshot.team.leadAgentId,
  )
  const timelineTickPositions = snapshots.map((entry, index) => {
    const at = timestamp(entry.generatedAt)
    const position = totalElapsed > 0 && at !== null
      ? ((at - startTime) / totalElapsed) * 100
      : latestIndex > 0
        ? (index / latestIndex) * 100
        : 0
    return Math.max(0, Math.min(100, position))
  })
  const timelineExtent = totalElapsed > 0 ? totalElapsed : Math.max(1, latestIndex)
  const timelineValue = totalElapsed > 0
    ? Math.max(0, Math.min(totalElapsed, cursorTime - startTime))
    : Math.max(0, selectedIndex)
  const timelinePosition = latestIndex <= 0
    ? 100
    : Math.max(0, Math.min(100, (timelineValue / timelineExtent) * 100))

  const enterReplay = () => {
    focusHistoryAction.current = true
    setPlaying(false)
    setHistoryIndex(sessionId, Math.max(0, selectedIndex))
  }
  const returnToLatest = () => {
    focusHistoryAction.current = true
    setPlaying(false)
    setHistoryIndex(sessionId, null)
  }
  const checkAgain = sourceLabel && !latestSnapshot?.deletedAt && !timeline?.error ? (
    <Button variant="ghost" className="[[data-touch-h5]_&]:min-h-11" loading={timeline?.loading} onClick={retry}>
      {t('agentTeams.read.check')}
    </Button>
  ) : null
  const togglePlayback = () => {
    if (selectedIndex >= latestIndex) {
      setHistoryIndex(sessionId, 0)
      setPlaying(latestIndex > 0)
      return
    }
    setPlaying((current) => !current)
  }
  const closeCommunication = () => {
    setCommunicationOpen(false)
    setMemberSelection(null)
    setFeedFocusedTaskId(null)
  }
  const closeTask = () => {
    setSelectedTaskId(null)
    const trigger = taskTrigger.current?.isConnected ? taskTrigger.current : rail.current
    trigger?.focus({ preventScroll: true })
  }
  const selectMember = (member: TeamMember) => {
    if (communicationOpen && selectedMemberId === member.agentId) {
      closeCommunication()
      return
    }
    setFeedFocusedTaskId(null)
    setMemberSelection({ agentId: member.agentId })
    setCommunicationOpen(true)
  }
  const openInspectorTask: OpenHandoffTask = (taskId, trigger) => {
    setPlaying(false)
    taskTrigger.current = singlePanel ? memberTrigger.current : trigger
    if (singlePanel) closeCommunication()
    if (taskId === selectedTaskId) taskClose.current?.focus({ preventScroll: true })
    setSelectedTaskId(taskId)
  }
  const showTaskMessage = (agentId: string, messageId: string) => {
    setPlaying(false)
    setFeedFocusedTaskId(null)
    setMemberSelection({ agentId, target: { messageId } })
    setCommunicationOpen(true)
  }
  const seekTimeline = (value: number) => {
    setPlaying(false)
    if (totalElapsed <= 0) {
      setHistoryIndex(sessionId, Math.max(0, Math.min(latestIndex, Math.round(value))))
      return
    }
    const targetTime = startTime + value
    let targetIndex = 0
    snapshots.forEach((entry, index) => {
      const at = timestamp(entry.generatedAt)
      if (at !== null && at <= targetTime) targetIndex = index
    })
    setHistoryIndex(sessionId, targetIndex)
  }
  const openSelectedExecution = () => {
    if (!selectedMember) return
    if (selectedMemberIsLead) {
      useTabStore.getState().openTab(
        snapshot.team.leadSessionId ?? sessionId,
        selectedMember.name || selectedMember.role,
        'session',
      )
      return
    }
    openMemberSession(selectedMember, snapshot.team, snapshot)
  }

  return (
    <section
      ref={measureWorkbench}
      aria-label={t('agentTeams.title')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || (!selectedTask && !communicationOpen)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.repeat) return
        if (singlePanel || !selectedTask || pane.current?.contains(event.target as Node)) closeCommunication()
        else closeTask()
      }}
      // Find-in-page scope for the message lists' controller (useTranscriptFind).
      data-agent-teams-workbench=""
      className="relative flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden bg-[var(--color-surface)] text-[var(--color-text-primary)]"
    >
      <header className="@container shrink-0 border-b border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2 px-3 py-2.5 @min-[600px]:gap-x-4 @min-[600px]:px-[18px]">
          <div className="min-w-0 max-w-full @min-[600px]:max-w-[240px]">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[15px] font-semibold" title={snapshot.team.name}>
                {snapshot.team.name}
              </span>
              <Badge wrap>{t(sourceLabel ?? 'agentTeams.experimental')}</Badge>
            </div>
            <div className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
              {t('agentTeams.name')} · {phaseLabel(phase, t)}
            </div>
          </div>

          <div className="order-last flex w-full min-w-0 flex-wrap gap-y-1 text-xs tabular-nums @min-[720px]:order-none @min-[720px]:flex-[1_1_320px] @min-[720px]:border-l @min-[720px]:border-[var(--color-border)] @min-[720px]:pl-4 @min-[960px]:basis-[400px] @min-[960px]:text-[13px]">
            <SummaryRow label={t('agentTeams.stats.tasks')}>
              <span>{t('agentTeams.stats.completed')} {counts.completed}/{snapshot.tasks.length}</span>
              <span>{t('agentTeams.stats.running')} {counts.running}</span>
              <span>{t('agentTeams.stats.blocked')} {counts.blocked}</span>
              <span>{t('agentTeams.stats.available')} {counts.open}</span>
            </SummaryRow>
            <SummaryRow label={t('agentTeams.stats.members')}>
              {MEMBER_STATES.map(state => {
                const count = memberCounts.get(state) ?? 0
                if (!count && state !== 'working') return null
                const tone = MEMBER_DOTS[state]
                const label = state === 'retrying' ? t('agentTeams.stats.retrying') : t(`agentTeams.member.${state}`)
                return (
                  <span key={state} className={tone ? 'inline-flex items-center gap-1.5 font-semibold' : undefined}>
                    {tone && <StatusDot tone={tone} />}
                    {label} {count}
                  </span>
                )
              })}
            </SummaryRow>
          </div>

          {historyIndex === null && !latestSnapshot?.deletedAt ? (
            <div data-testid="agent-teams-live-controls" className="ml-auto flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 @min-[520px]:gap-x-3">
              {followingLive ? (
                <>
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium" title={t('agentTeams.live.following')}>
                    <StatusDot tone="info" />
                    {t('agentTeams.live')}
                  </span>
                  <div className="flex flex-col gap-0.5">
                    <TimelineStat icon={Timer} label={t('agentTeams.live.elapsed')} value={formatDuration(elapsed)} />
                    <TimelineStat icon={Clock} label={t('agentTeams.live.sessionClock')} value={formatClock(snapshot.generatedAt)} />
                  </div>
                </>
              ) : !timeline?.error && (
                <>
                  <TimelineStat icon={Clock} label={t('agentTeams.live.sessionClock')} value={formatClock(snapshot.generatedAt)} />
                  {checkAgain}
                </>
              )}
              <Button ref={historyAction} variant="secondary" size="base" className="shrink-0 whitespace-nowrap [[data-touch-h5]_&]:min-h-11" onClick={enterReplay}>
                {t('agentTeams.reviewHistory')}
              </Button>
            </div>
          ) : (
            <div data-testid="agent-teams-replay-controls" className="flex min-w-0 flex-[1_1_560px] flex-wrap items-center gap-x-3.5 gap-y-2">
              <Button
                ref={latestIndex > 0 ? historyAction : undefined}
                variant="primary"
                size="base"
                className="w-[86px] shrink-0 whitespace-nowrap [[data-touch-h5]_&]:min-h-11"
                icon={playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                disabled={latestIndex <= 0}
                onClick={togglePlayback}
              >
                {playing
                  ? t('agentTeams.replay.pause')
                  : selectedIndex >= latestIndex
                    ? t('agentTeams.replay.replay')
                    : t('agentTeams.replay.play')}
              </Button>
              <SegmentedControl
                label={t('agentTeams.replay.speed')}
                items={REPLAY_SPEEDS}
                value={replaySpeed}
                onChange={setReplaySpeed}
                size="sm"
                className="shrink-0 tabular-nums [[data-touch-h5]_&>button]:min-h-11 [[data-touch-h5]_&>button]:min-w-11"
              />
              <div className="min-w-[180px] flex-1">
                <div className="mb-1 flex justify-between gap-2 text-[11px] font-semibold text-[var(--color-text-tertiary)]">
                  <span className="min-w-0 truncate">{t('agentTeams.replay.timeline')}</span>
                  <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                    {formatDuration(cursorTime - startTime)} / {formatDuration(totalElapsed)}
                  </span>
                </div>
                <div className="relative h-[18px]">
                  <div className="absolute inset-x-0 top-2 h-1 rounded-full bg-[var(--color-surface-container-high)]" />
                  <div
                    data-testid="agent-teams-replay-progress"
                    className="absolute left-0 top-2 h-1 rounded-full bg-[var(--color-brand)]"
                    style={{ width: `${timelinePosition}%` }}
                  />
                  {timelineTickPositions.map((position, index) => (
                    <span
                      key={`${snapshots[index]?.version ?? index}-${index}`}
                      aria-hidden="true"
                      className="absolute top-[5px] h-[10px] w-px bg-[var(--color-text-tertiary)] opacity-30"
                      style={{ left: `${position}%` }}
                    />
                  ))}
                  <span
                    aria-hidden="true"
                    data-testid="agent-teams-replay-thumb"
                    className="absolute top-1 h-3 w-3 -translate-x-1/2 rounded-full border-[3px] border-[var(--color-brand)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-card)]"
                    style={{ left: `${timelinePosition}%` }}
                  />
                  <input
                    type="range"
                    disabled={latestIndex <= 0}
                    min={0}
                    max={timelineExtent}
                    step={1}
                    value={timelineValue}
                    aria-label={t('agentTeams.replay.timeline')}
                    onChange={event => seekTimeline(Number(event.target.value))}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                      event.preventDefault()
                      setPlaying(false)
                      setHistoryIndex(
                        sessionId,
                        Math.max(0, Math.min(latestIndex, selectedIndex + (event.key === 'ArrowRight' ? 1 : -1))),
                      )
                    }}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0 focus-visible:opacity-100 focus-visible:accent-[var(--color-brand)]"
                  />
                </div>
              </div>
              {!latestSnapshot?.deletedAt && (
                <Button
                  ref={latestIndex <= 0 ? historyAction : undefined}
                  variant="secondary"
                  size="sm"
                  className="shrink-0 whitespace-nowrap [[data-touch-h5]_&]:min-h-11"
                  icon={canFollowLive ? <Radio size={12} aria-hidden="true" /> : undefined}
                  onClick={returnToLatest}
                >
                  {t(canFollowLive ? 'agentTeams.backToLive' : 'agentTeams.read.latest')}
                </Button>
              )}
              {checkAgain}
              <div className="shrink-0 border-l border-[var(--color-border)] pl-3.5">
                <TimelineStat icon={Clock} label={t('agentTeams.live.sessionClock')} value={formatClock(snapshot.generatedAt)} />
              </div>
            </div>
          )}
        </div>
        {timeline?.error && (
          <div role="alert" className="flex items-center justify-between gap-2 border-t border-[var(--color-border)] px-3 py-1 text-xs text-[var(--color-text-secondary)]">
            <span>{t('agentTeams.read.stale', { time: formatClock(latestSnapshot?.generatedAt) })}</span>
            <Button variant="secondary" size="sm" className="shrink-0 [[data-touch-h5]_&]:min-h-11" loading={timeline.loading} onClick={retry}>
              {t('common.retry')}
            </Button>
          </div>
        )}
        {timeline?.historyEvicted && (
          <p role="status" className="px-3 pb-2 text-xs text-[var(--color-text-secondary)]">{t('agentTeams.replay.evicted')}</p>
        )}
      </header>

      <div className="relative flex min-h-0 flex-1">
        {/* Keep the canvas mounted at its rail width behind a full-width pane. */}
        <div
          data-testid="agent-teams-office-viewport"
          aria-hidden={singlePanel || undefined}
          className={`relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--color-surface)] ${singlePanel ? 'invisible mr-14 [[data-touch-h5]_&]:mr-11' : ''}`}
          onClickCapture={event => {
            const button = (event.target as Element).closest('button')
            if (button?.matches('.agent-teams-task')) taskTrigger.current = button
            if (button?.matches('.agent-teams-person')) memberTrigger.current = button
          }}
        >
          <AgentTeamsCanvas
            snapshots={snapshots}
            splitView={communicationOpen && !singlePanel}
            selectedIndex={selectedIndex}
            snapshot={snapshot}
            previousSnapshot={previousSnapshot}
            leadIsStreaming={followingLive && leadIsStreaming}
            activeMessageId={activeMessageId}
            focusedTaskId={feedFocusedTaskId}
            selectedMemberId={selectedMemberId}
            onSelectMember={selectMember}
            onSelectTask={task => setSelectedTaskId(task.id)}
          />
          {selectedTask && (
            <TaskDetailPanel
              key={selectedTask.id}
              task={selectedTask}
              snapshot={snapshot}
              snapshots={snapshots}
              selectedIndex={selectedIndex}
              onShowMessage={showTaskMessage}
              onOpenTask={id => {
                setPlaying(false)
                setSelectedTaskId(id)
              }}
              closeRef={taskClose}
              onClose={closeTask}
              t={t}
            />
          )}
        </div>

        {communicationOpen ? (
          <aside
            ref={pane}
            data-testid="agent-teams-communication-pane"
            className={`h-full min-w-0 bg-[var(--color-surface-container-lowest)] ${singlePanel ? 'absolute inset-0' : 'w-[400px] shrink-0 border-l border-[var(--color-border)]'}`}
          >
            {selectedMember && (
              <AgentTeamsMemberInspector
                snapshots={snapshots}
                selectedIndex={selectedIndex}
                snapshot={snapshot}
                member={selectedMember}
                positions={memberPositions}
                viewingLatest={viewingLatest}
                isLead={selectedMemberIsLead}
                leadIsStreaming={followingLive && leadIsStreaming}
                readOnly={!followingLive}
                now={followingLive ? now : undefined}
                onBack={() => setMemberSelection(null)}
                onClose={closeCommunication}
                onOpenExecution={openSelectedExecution}
                onOpenTask={openInspectorTask}
                messageTarget={memberSelection?.target}
              />
            )}
            {/* Keep the reader's filter, expanded messages and scroll position while inspecting a member. */}
            <div hidden={inspectingMember} className="relative h-full min-h-0">
              <AgentTeamsCommunicationFeed
                snapshot={snapshot}
                position={feedPosition}
                active={!inspectingMember}
                fill
                onFocusTask={setFeedFocusedTaskId}
              />
              <div className="absolute right-3 top-2.5 z-[var(--z-raised)] [[data-touch-h5]_&]:top-0">
                <IconButton
                  ref={feedClose}
                  icon={<ChevronRight aria-hidden="true" />}
                  label={t('agentTeams.communication.close')}
                  size={isTouchH5Document() ? '2xl' : 'sm'}
                  tone="muted"
                  bordered
                  onClick={closeCommunication}
                />
              </div>
            </div>
          </aside>
        ) : (
          <button
            ref={rail}
            type="button"
            data-testid="agent-teams-communication-rail"
            title={t('agentTeams.communication.open')}
            onClick={() => setCommunicationOpen(true)}
            className="flex h-full w-14 shrink-0 flex-col items-center gap-3 border-l border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] py-3 outline-none transition-colors hover:bg-[var(--color-surface-container-low)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] [[data-touch-h5]_&]:w-11"
          >
            <span className="flex h-[30px] w-[30px] items-center justify-center rounded-[var(--radius-md)] border border-[var(--color-outline)] text-[var(--color-text-secondary)]">
              <ChevronLeft size={14} strokeWidth={2.4} aria-hidden="true" />
            </span>
            <span className="text-[11px] font-semibold text-[var(--color-text-secondary)] [writing-mode:vertical-rl]">
              {t('agentTeams.communication.title')}
            </span>
            <span className="rounded-full bg-[var(--color-surface-container)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
              {snapshot.messages.length}
            </span>
            <span
              className={[
                'h-2 w-2 rounded-full',
                activeMessageId
                  ? 'agent-teams-live-dot bg-[var(--color-info)]'
                  : 'bg-[var(--color-outline)]',
              ].join(' ')}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
    </section>
  )
}

function TaskDetailPanel({
  task,
  snapshot,
  snapshots,
  selectedIndex,
  onOpenTask,
  onShowMessage,
  closeRef,
  onClose,
  t,
}: {
  task: TeamWorkbenchTask
  snapshot: TeamWorkbenchSnapshot
  snapshots: TeamWorkbenchSnapshot[]
  selectedIndex: number
  onOpenTask: OpenHandoffTask
  onShowMessage: (agentId: string, messageId: string) => void
  closeRef: Ref<HTMLButtonElement>
  onClose: () => void
  t: TranslationFn
}) {
  const owner = handoffMember(snapshot.team, inferTaskOwner(task, snapshot)?.identity)
  const handoff = useTeamHandoffs(snapshot, snapshots, selectedIndex, owner?.agentId).get(task.id)!
  return (
    <aside
      data-testid="agent-teams-task-detail"
      data-task-id={task.id}
      className="agent-teams-drawer absolute bottom-4 right-4 z-[var(--z-drawer)] flex max-h-[calc(100%-2rem)] w-[360px] max-w-[calc(100%-2rem)] flex-col gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-4 shadow-[var(--shadow-dropdown)] [overflow-wrap:anywhere]"
    >
      <div className="flex max-h-32 shrink-0 items-start gap-3">
        <div className="min-w-0 flex-1 self-stretch overflow-y-auto">
          <div className="font-mono text-[11px] font-medium text-[var(--color-text-tertiary)]">
            #{task.id}
          </div>
          <h3 className="mt-1 text-[13px] font-semibold leading-snug">{task.subject}</h3>
        </div>
        <IconButton
          ref={closeRef}
          icon={<X aria-hidden="true" />}
          label={t('agentTeams.task.closeDetail')}
          size={isTouchH5Document() ? '2xl' : 'sm'}
          tone="muted"
          onClick={onClose}
        />
      </div>
      <div
        tabIndex={0}
        className="min-h-0 overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
      >
        {task.description ? (
          <p className="mb-3 whitespace-pre-wrap text-[12px] leading-relaxed text-[var(--color-text-secondary)]">
            {task.description}
          </p>
        ) : null}
        <div className="border-t border-[var(--color-border)] pt-2">
          <p className="text-xs font-semibold">{t('agentTeams.handoff.title')}</p>
          <AgentTeamsHandoff
            handoff={handoff}
            onOpenTask={onOpenTask}
            onShowMessage={messageId => {
              if (owner) onShowMessage(owner.agentId, messageId)
            }}
          />
        </div>
      </div>
    </aside>
  )
}
