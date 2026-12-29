import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { ArrowRight, Megaphone, MessageSquare, Settings2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'
import { useTranslation, type TranslationKey } from '../../i18n'
import type { TeamMember, TeamWorkbenchMessage, TeamWorkbenchSnapshot } from '../../types/team'
import { AgentTeamsRevealMore } from './AgentTeamsRevealMore'
import { MEMBER_AVATARS, memberAccentColor } from './agentTeamsAvatars'
import { useProgressiveReveal } from './useProgressiveReveal'
import { useTranscriptFind, type TranscriptFindPosition } from './useTranscriptFind'
import {
  formatWorkbenchMessageTime,
  getMemberAvatarKey,
  parseCommunicationMessage,
  resolveTeamMemberIdentity,
  type MemberAvatarKey,
} from './agentTeamsModel'

type TranslationFn = ReturnType<typeof useTranslation>
type FeedCategory = 'assignment' | 'peer' | 'report' | 'system'
type FeedFilter = 'all' | FeedCategory
export type FeedPosition = {
  filter: FeedFilter
  limit: number
  scrollTop: number
  anchor?: { id: string; offset: number }
  expanded: ReadonlySet<string>
  find: TranscriptFindPosition | null
}

function readingAnchor(list: HTMLElement): FeedPosition['anchor'] {
  if (list.scrollTop <= 0) return
  const { left, top, width } = list.getBoundingClientRect()
  const row = document.elementFromPoint?.(left + width / 2, top + 1)?.closest<HTMLElement>('[data-find-row]')
  if (row?.dataset.findRow && list.contains(row)) {
    return { id: row.dataset.findRow, offset: row.getBoundingClientRect().top - top }
  }
}

/** Beyond this the body collapses behind a "show more" toggle. */
const COLLAPSED_BODY_CHARS = 260

type WorkbenchMessageBody = ReturnType<typeof parseCommunicationMessage>['body']
type LifecycleBody = Extract<WorkbenchMessageBody, { kind: 'lifecycle' }>

type VisibleFeedRow = {
  message: TeamWorkbenchMessage
  body: WorkbenchMessageBody
  category: FeedCategory
  repeats: number
}

type MessageParticipant = {
  member: TeamMember
  avatarKey: MemberAvatarKey
  accent: string
}

function resolveParticipant(
  value: string,
  snapshot: TeamWorkbenchSnapshot,
  fallbackIndex: number,
): MessageParticipant {
  const { member, isLead } = resolveTeamMemberIdentity(snapshot.team, value)

  return {
    member,
    avatarKey: getMemberAvatarKey(member, isLead),
    accent: memberAccentColor(member.color, fallbackIndex),
  }
}

function isLeadIdentity(value: string, snapshot: TeamWorkbenchSnapshot): boolean {
  if (!value || value === '*') return false
  return resolveTeamMemberIdentity(snapshot.team, value).isLead
}

/**
 * CLI transport kinds describe how an envelope moved, not what the team was
 * doing. Derive the v2 communication groups from parsed protocol bodies and
 * the actual route while accepting both bare names and `name@team` ids.
 */
function classifyMessage(
  message: TeamWorkbenchMessage,
  body: WorkbenchMessageBody,
  snapshot: TeamWorkbenchSnapshot,
): FeedCategory {
  if (body.kind === 'assignment') return body.selfClaim ? 'system' : 'assignment'
  if (body.kind === 'lifecycle') return 'system'
  if (message.protocolType || message.kind === 'system') return 'system'

  const senderIsLead = isLeadIdentity(message.from, snapshot)
  if (message.kind === 'broadcast') return senderIsLead ? 'assignment' : 'report'

  const recipients = Array.from(new Set([message.to, ...message.recipients])).filter(Boolean)
  const targetsLead = recipients.some((recipient) => isLeadIdentity(recipient, snapshot))
  const targetsMember = recipients.some((recipient) => !isLeadIdentity(recipient, snapshot))

  if (senderIsLead && targetsMember) return 'assignment'
  if (!senderIsLead && targetsLead) return 'report'
  if (message.kind === 'direct') return 'peer'
  return 'system'
}

function transportIcon(kind: TeamWorkbenchMessage['kind']): LucideIcon {
  if (kind === 'broadcast') return Megaphone
  if (kind === 'direct') return MessageSquare
  return Settings2
}

function categoryLabel(category: FeedCategory, t: TranslationFn): string {
  if (category === 'assignment') return t('agentTeams.communication.assignment')
  if (category === 'peer') return t('agentTeams.communication.peer')
  if (category === 'report') return t('agentTeams.communication.report')
  return t('agentTeams.communication.system')
}

function categoryTagClass(category: FeedCategory): string {
  if (category === 'assignment') {
    return 'border-transparent bg-[var(--color-info-container)] text-[var(--color-on-info-container)]'
  }
  if (category === 'peer') {
    return 'border-[var(--color-memory-border)] bg-[var(--color-tertiary-container)] text-[var(--color-tertiary)]'
  }
  if (category === 'system') {
    return 'border-transparent bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]'
  }
  return 'border-[var(--color-outline)] bg-[var(--color-surface-container-lowest)] text-[var(--color-text-secondary)]'
}

function categoryAccent(category: FeedCategory): string {
  if (category === 'assignment') return 'var(--color-info)'
  if (category === 'peer') return 'var(--color-tertiary)'
  if (category === 'system') return 'var(--color-text-tertiary)'
  return 'var(--color-text-secondary)'
}

function lifecycleStatus(body: LifecycleBody, t: TranslationFn): string {
  if (body.type !== 'idle_notification') return t(`agentTeams.communication.lifecycle.${body.type}` as TranslationKey)
  if (body.failureReason) return ''
  if (body.idleReason === 'failed' || body.completedStatus === 'failed') return t('agentTeams.communication.failed')
  if (body.idleReason === 'interrupted') return t('agentTeams.phase.interrupted')
  if (body.completedStatus === 'blocked') return t('agentTeams.task.blocked')
  if (body.completedStatus === 'resolved') return t('agentTeams.task.completed')
  // A result can arrive while the next turn is already running.
  if (body.result || body.detail) return ''
  return body.idleReason === 'available' ? t('agentTeams.communication.available') : t('agentTeams.member.idle')
}

function lifecycleNarration(
  message: TeamWorkbenchMessage,
  body: LifecycleBody,
  t: TranslationFn,
): string {
  const targets = new Set([message.to, ...message.recipients])
  targets.delete('*')
  const recipients = targets.size ? [...targets].join(', ') : t('agentTeams.communication.everyone')
  const route = `${message.from} → ${recipients}`
  const status = lifecycleStatus(body, t)
  const lines = [status ? `${route} · ${status}` : route]
  if (body.detail) lines.push(body.detail)
  if (body.failureReason) lines.push(`${t('agentTeams.communication.failureReason')} · ${body.failureReason}`)
  if (body.result) lines.push(`${t('agentTeams.communication.result')} · ${body.result}`)
  if (body.summary) lines.push(`${t('agentTeams.communication.summary')} · ${body.summary}`)
  return lines.join('\n')
}

/** Picking work up and being handed it are different events, so they read differently. */
function assignmentNarration(
  body: Extract<WorkbenchMessageBody, { kind: 'assignment' }>,
  message: TeamWorkbenchMessage,
  t: TranslationFn,
): string {
  const taskId = body.taskId ?? message.taskId
  return t(
    body.selfClaim
      ? 'agentTeams.communication.taskClaimed'
      : 'agentTeams.communication.taskAssignment',
    {
      task: taskId ? `#${taskId}` : '',
      subject: body.subject ?? '',
      name: body.selfClaim ? message.from : (message.recipients[0] ?? message.to),
    },
  )
}

function readableSystemText(
  body: Extract<WorkbenchMessageBody, { kind: 'text' }>,
  t: TranslationFn,
): string {
  const text = body.text.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return text
  return t('agentTeams.communication.system')
}

function rowDisplayText(
  message: TeamWorkbenchMessage,
  body: WorkbenchMessageBody,
  category: FeedCategory,
  t: TranslationFn,
): string {
  if (body.kind === 'lifecycle') return lifecycleNarration(message, body, t)
  if (body.kind === 'assignment') return assignmentNarration(body, message, t)
  return category === 'system' ? readableSystemText(body, t) : body.text
}

/** Protocol notices and system text share a compact layout. */
function isCompactRow(body: WorkbenchMessageBody, category: FeedCategory): boolean {
  return body.kind !== 'text' || category === 'system'
}

/** What a row shows, in on-screen order, for find-in-page over unmounted rows. */
function feedRowFindText({ message, body, category, repeats }: VisibleFeedRow, t: TranslationFn): string {
  const text = rowDisplayText(message, body, category, t)
  const task = message.taskId ? `#${message.taskId}` : ''
  const time = formatWorkbenchMessageTime(message.timestamp)
  if (isCompactRow(body, category)) {
    return [categoryLabel(category, t), text, task, repeats > 1 ? `×${repeats}` : '', time].join('\n')
  }
  const recipient = message.kind === 'broadcast' ? t('agentTeams.communication.everyone') : message.to
  return [categoryLabel(category, t), task, time, message.from, recipient, text].join('\n')
}

export function AgentTeamsCommunicationFeed({
  snapshot,
  fill = false,
  active = true,
  position,
  onFocusTask,
}: {
  snapshot: TeamWorkbenchSnapshot
  /** Full-height layouts let the feed own its column instead of a fixed strip. */
  fill?: boolean
  /** Keep the feed mounted behind the inspector without owning find or paging. */
  active?: boolean
  /** A narrow pane must close before the reader can reach the member on the canvas. */
  position?: MutableRefObject<FeedPosition | null>
  /** Lights up the task a row is about on the map, reusing its focus channel. */
  onFocusTask?: (taskId: string | null) => void
}) {
  const t = useTranslation()
  const [initial] = useState(() => position?.current)
  const [filter, setFilter] = useState<FeedFilter>(initial?.filter ?? 'all')

  const [expanded, setExpanded] = useState(() => initial?.expanded ?? new Set<string>())
  const toggleExpanded = useCallback((id: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const { rows, categoryCounts } = useMemo(() => {
    const rows: VisibleFeedRow[] = []
    const categoryCounts = { assignment: 0, peer: 0, report: 0, system: 0 }
    let previousKey: string | undefined
    // Walk the complete history newest first. Even a report hidden by a
    // filter separates two runs of otherwise identical notifications.
    for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
      const { message, body, repeatKey } = parseCommunicationMessage(snapshot.messages[index]!)
      const category = classifyMessage(message, body, snapshot)
      categoryCounts[category] += 1
      if (repeatKey && repeatKey === previousKey) {
        rows[rows.length - 1]!.repeats += 1
      } else {
        rows.push({ message, body, category, repeats: 1 })
      }
      previousKey = repeatKey
    }
    return { rows, categoryCounts }
  }, [snapshot])
  const filters: Array<{ key: FeedFilter; label: string; count: number }> = [
    { key: 'all', label: t('agentTeams.communication.all'), count: snapshot.messages.length },
    { key: 'assignment', label: categoryLabel('assignment', t), count: categoryCounts.assignment },
    { key: 'peer', label: categoryLabel('peer', t), count: categoryCounts.peer },
    { key: 'report', label: categoryLabel('report', t), count: categoryCounts.report },
    { key: 'system', label: categoryLabel('system', t), count: categoryCounts.system },
  ]
  const visibleRows = useMemo(
    () => (filter === 'all' ? rows : rows.filter(({ category }) => category === filter)),
    [filter, rows],
  )

  const reveal = useProgressiveReveal(visibleRows.length, filter, active, initial?.limit)
  const { limit, revealThrough, scrollRootRef } = reveal
  const anchor = useRef(initial?.anchor)
  const restoreTop = useRef(initial?.scrollTop)
  useLayoutEffect(() => {
    const list = scrollRootRef.current
    if (!active || !list) return
    // Newest-first inserts can push the first visible message onto the next page.
    const saved = anchor.current
    if (saved) {
      const index = visibleRows.findIndex(row => row.message.id === saved.id)
      if (index >= limit) {
        revealThrough(index)
        return
      }
      const row = index >= 0 ? list.querySelector('[data-find-transcript]')?.children[index] : null
      if (row) {
        list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset
        restoreTop.current = undefined
        return
      }
      anchor.current = undefined
    }
    if (restoreTop.current !== undefined) {
      list.scrollTop = restoreTop.current
      restoreTop.current = undefined
    }
  }, [active, limit, revealThrough, scrollRootRef, visibleRows])

  const mountedRows = visibleRows.slice(0, limit)
  const findPosition = useTranscriptFind({
    enabled: active,
    initialPosition: initial?.find,
    rows: visibleRows,
    rowKey: (row) => row.message.id,
    rowText: (row) => feedRowFindText(row, t),
    revealThrough,
    anchorRef: scrollRootRef,
  })

  useLayoutEffect(() => {
    const list = scrollRootRef.current
    if (!position || !active || !list) return
    return () => {
      position.current = {
        filter,
        limit,
        scrollTop: list.scrollTop,
        anchor: anchor.current,
        expanded,
        find: findPosition.current,
      }
    }
  }, [active, expanded, filter, findPosition, limit, position, scrollRootRef])

  return (
    <section
      data-testid="agent-teams-communication"
      className={[
        'flex min-h-0 flex-col border-[var(--color-border)] bg-[var(--color-surface)]',
        fill
          ? 'h-full w-full min-w-0'
          : 'h-[240px] shrink-0 border-t',
      ].join(' ')}
    >
      <div className="shrink-0 border-b border-[var(--color-border)] px-3.5 py-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="text-[15px] font-semibold tracking-[-0.2px]">
            {t('agentTeams.communication.title')}
          </h3>
          <span
            data-testid="agent-teams-message-count"
            className="font-mono text-[12px] tabular-nums text-[var(--color-text-tertiary)]"
          >
            {t('agentTeams.communication.count', { count: snapshot.messages.length })}
          </span>
        </div>

        <SegmentedControl<FeedFilter>
          label={t('agentTeams.communication.title')}
          size="sm"
          className="mt-2.5 min-w-0 [[data-touch-h5]_&>button]:min-h-11 [[data-touch-h5]_&>button]:min-w-11"
          items={filters.map(({ key, label, count }) => ({
            value: key,
            label: <span data-testid={`agent-teams-filter-${key}`} data-count={count}>{label}</span>,
          }))}
          value={filter}
          onChange={next => {
            if (next === filter) return
            anchor.current = undefined
            if (scrollRootRef.current) scrollRootRef.current.scrollTop = 0
            setFilter(next)
          }}
        />
      </div>

      <div
        ref={scrollRootRef}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={event => {
          if (active) anchor.current = readingAnchor(event.currentTarget)
        }}
      >
        {visibleRows.length === 0 ? (
          <div className="flex min-h-28 items-center justify-center px-6 text-center text-[11px] leading-5 text-[var(--color-text-tertiary)]">
            {rows.length === 0 ? t('agentTeams.communication.empty') : t('search.global.noResults')}
          </div>
        ) : (
          <div data-find-transcript="" className="divide-y divide-[var(--color-border)]">
            {mountedRows.map((row, index) => (
              <FeedRow
                key={row.message.id}
                {...row}
                isLatest={index === 0}
                expanded={expanded.has(row.message.id)}
                onToggleExpanded={toggleExpanded}
                snapshot={snapshot}
                onFocusTask={onFocusTask}
                t={t}
              />
            ))}
          </div>
        )}
        <AgentTeamsRevealMore reveal={reveal} remaining={visibleRows.length - mountedRows.length} />
      </div>
    </section>
  )
}

/**
 * Memoized so the workbench's one-second clock and canvas hover focus, which
 * re-render this feed without changing the snapshot, leave mounted rows alone.
 */
const FeedRow = memo(function FeedRow({
  message,
  body,
  category,
  repeats,
  isLatest,
  expanded,
  onToggleExpanded,
  snapshot,
  onFocusTask,
  t,
}: VisibleFeedRow & {
  isLatest: boolean
  expanded: boolean
  onToggleExpanded: (id: string) => void
  snapshot: TeamWorkbenchSnapshot
  onFocusTask?: (taskId: string | null) => void
  t: TranslationFn
}) {
  const focusedTaskId = (body.kind === 'assignment' ? body.taskId : undefined) ?? message.taskId
  const time = formatWorkbenchMessageTime(message.timestamp)
  const text = rowDisplayText(message, body, category, t)
  const compact = isCompactRow(body, category)
  const rowProps = {
    'data-testid': `agent-teams-message-${message.id}`,
    'data-find-row': message.id,
    'data-message-body': body.kind,
    'data-message-kind': message.kind,
    'data-message-category': category,
    onMouseEnter: focusedTaskId ? () => onFocusTask?.(focusedTaskId) : undefined,
    onMouseLeave: focusedTaskId ? () => onFocusTask?.(null) : undefined,
  }

  if (compact) {
    const wrap = body.kind === 'lifecycle' && text.includes('\n')
    return (
      <article
        {...rowProps}
        className="bg-[var(--color-surface-container-low)] px-3.5 py-2"
      >
        <div className={`flex min-w-0 gap-2 ${wrap ? 'items-baseline' : 'items-center'}`}>
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: categoryAccent(category) }}
            aria-hidden="true"
          />
          <span
            className="shrink-0 text-[11px] font-semibold"
            style={{ color: categoryAccent(category) }}
          >
            {categoryLabel(category, t)}
          </span>
          <p
            data-testid={`agent-teams-message-${message.id}-body`}
            className={[
              'min-w-0 flex-1 text-xs leading-[1.4] text-[var(--color-text-secondary)]',
              wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate',
            ].join(' ')}
            title={wrap ? undefined : text}
          >
            {text}
          </p>
          {message.taskId ? (
            <span className="shrink-0 rounded-full bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-text-tertiary)]">
              {`#${message.taskId}`}
            </span>
          ) : null}
          {repeats > 1 ? (
            <span
              data-testid={`agent-teams-message-${message.id}-repeats`}
              className="shrink-0 rounded-full bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
            >
              {`×${repeats}`}
            </span>
          ) : null}
          <time
            dateTime={message.timestamp}
            className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
          >
            {time}
          </time>
        </div>
      </article>
    )
  }

  const isTruncatable = text.length > COLLAPSED_BODY_CHARS
  const collapsed = isTruncatable && !expanded
  const recipient = message.kind === 'broadcast'
    ? t('agentTeams.communication.everyone')
    : message.to
  const senderParticipant = resolveParticipant(message.from, snapshot, 0)
  const recipientParticipant = message.kind === 'direct'
    ? resolveParticipant(message.to, snapshot, 1)
    : null
  const Icon = transportIcon(message.kind)

  return (
    <article {...rowProps} className="relative px-3.5 py-3">
      {isLatest ? (
        <span className="absolute bottom-3 left-0 top-3 w-0.5 rounded-r-full bg-[var(--color-info)]" aria-hidden="true" />
      ) : null}

      <div className="flex min-w-0 items-center gap-2">
        <span
          className={[
            'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold',
            categoryTagClass(category),
          ].join(' ')}
        >
          <Icon size={12} strokeWidth={2} aria-hidden="true" />
          {categoryLabel(category, t)}
        </span>
        {message.taskId ? (
          <span className="shrink-0 rounded-full bg-[var(--color-surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-text-tertiary)]">
            #{message.taskId}
          </span>
        ) : null}
        <time
          dateTime={message.timestamp}
          className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]"
        >
          {time}
        </time>
      </div>

      <div
        data-testid={`agent-teams-message-${message.id}-route`}
        className="mt-1.5 flex min-w-0 items-center gap-1.5"
      >
        <ParticipantFigure
          participant={senderParticipant}
          name={message.from}
          nameTestId={`agent-teams-message-${message.id}-from`}
          avatarTestId={`agent-teams-message-${message.id}-from-avatar`}
        />
        <ArrowRight size={12} strokeWidth={2} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
        {recipientParticipant ? (
          <ParticipantFigure
            participant={recipientParticipant}
            name={recipient}
            nameTestId={`agent-teams-message-${message.id}-to`}
            avatarTestId={`agent-teams-message-${message.id}-to-avatar`}
          />
        ) : (
          <span
            data-testid={`agent-teams-message-${message.id}-to`}
            className="inline-flex min-w-0 flex-1 items-center gap-1.5"
            title={recipient}
          >
            <span className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] text-[var(--color-text-secondary)]">
              <Megaphone size={11} strokeWidth={2} aria-hidden="true" />
            </span>
            <span className="min-w-0 truncate font-mono text-[11px] font-medium text-[var(--color-text-secondary)]">
              {recipient}
            </span>
          </span>
        )}
      </div>

      <div
        data-testid={`agent-teams-message-${message.id}-body`}
        data-collapsed={collapsed ? 'true' : 'false'}
        className="relative mt-[7px] text-[13px] leading-[1.55]"
      >
        <div className={collapsed ? 'max-h-[148px] overflow-hidden' : ''}>
          <MarkdownRenderer
            content={text}
            variant="compact"
            className="prose-p:first:mt-0 prose-p:last:mb-0 prose-p:text-[13px] prose-p:leading-[1.55] prose-li:text-[13px] prose-li:leading-[1.55] prose-headings:first:mt-0 prose-headings:text-[var(--color-text-primary)] prose-code:text-[11px]"
          />
        </div>
        {collapsed ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-b from-transparent to-[var(--color-surface)]"
          />
        ) : null}
      </div>

      {isTruncatable ? (
        <Button
          variant="link"
          size="xs"
          aria-expanded={expanded}
          onClick={() => onToggleExpanded(message.id)}
          className="relative mt-2 [[data-touch-h5]_&]:min-h-11 [[data-touch-h5]_&]:min-w-11"
        >
          {t(expanded ? 'agentTeams.communication.collapse' : 'agentTeams.communication.expand')}
        </Button>
      ) : null}
    </article>
  )
})

function ParticipantFigure({
  participant,
  name,
  nameTestId,
  avatarTestId,
}: {
  participant: MessageParticipant
  name: string
  nameTestId: string
  avatarTestId: string
}) {
  return (
    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5" title={name}>
      <span
        data-testid={avatarTestId}
        data-avatar-key={participant.avatarKey}
        aria-hidden="true"
        className="relative h-[22px] w-[22px] shrink-0"
      >
        <img
          src={MEMBER_AVATARS[participant.avatarKey]}
          alt=""
          draggable={false}
          className="h-full w-full select-none object-contain drop-shadow-[0_1px_1px_rgba(0,0,0,0.14)]"
        />
        <span
          className="absolute bottom-0 left-1/2 h-0.5 w-3 -translate-x-1/2 rounded-full border border-[var(--color-surface)]"
          style={{ background: participant.accent }}
        />
      </span>
      <span
        data-testid={nameTestId}
        className="min-w-0 truncate font-mono text-[11px] font-medium text-[var(--color-text-secondary)]"
      >
        {name}
      </span>
    </span>
  )
}
