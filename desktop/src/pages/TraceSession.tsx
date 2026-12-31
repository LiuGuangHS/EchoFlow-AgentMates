import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  RadioTower,
  RefreshCw,
} from 'lucide-react'
import { sessionsApi } from '../api/sessions'
import { tracesApi } from '../api/traces'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { useSessionStore } from '../stores/sessionStore'
import { useTranslation } from '../i18n'
import { isPlaceholderSessionTitle } from '@/lib/sessionTitle'
import type { MessageEntry } from '../types/session'
import type { TraceSession as TraceSessionData } from '../types/trace'
import { getDesktopHost } from '../lib/desktopHost'
import { isImeComposing } from '@/lib/ime'
import { detectPlatform } from '@/lib/workspace/shortcuts'
import { buildTraceWindowUrl } from '../lib/traceLaunch'
import { formatClockTime, formatDurationMs, formatTokenCount } from '../lib/trace/formatters'
import { Button } from '@/components/ui/Button'
import { Skeleton, SkeletonGroup } from '@/components/ui/Skeleton'
import { StatusDot } from '@/components/ui/Badge'
import { CopyButton } from '@/components/ui/CopyButton'
import { EmptyState } from '@/components/ui/EmptyState'
import { IconButton } from '@/components/ui/IconButton'
import { FindInPageModal } from '@/components/search/FindInPageModal'
import { TraceSplitLayout } from '../components/trace/TraceSplitLayout'
import { TraceTree } from '../components/trace/TraceTree'
import { TraceDetail } from '../components/trace/TraceDetail'
import { TraceSectionStateProvider } from '../components/trace/detail/Section'
import { LiveBadge, MetaChip, StatusPill, TypeIcon, spanDisplayTitle } from '../components/trace/TraceBadges'
import {
  buildTraceViewModel,
  type TraceSpan,
  type TraceViewModel,
} from '../lib/traceViewModel'

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string; stale: boolean }
  | { status: 'ready'; trace: TraceSessionData; messages: MessageEntry[] }

type TraceRequest = {
  sessionId: string
  connection: AbortSignal
  page: NonNullable<Parameters<typeof sessionsApi.getTrace>[2]>
  // One bounded scan window. Never retain a page of records just to restore a row.
  positions?: { revisionToken: string; rows: Map<number, { id: string | null; scrollTop: number }> }
}

function pagePosition(request: TraceRequest, trace: TraceSessionData) {
  if (trace.window && request.positions?.revisionToken === trace.window.revisionToken) {
    return request.positions.rows.get(trace.window.offset)
  }
}

type TraceTranslator = ReturnType<typeof useTranslation>

const TRACE_POLL_INTERVAL_MS = 1500

export function TraceSession({
  sessionId,
  standalone = false,
  onBack,
  pollIntervalMs = TRACE_POLL_INTERVAL_MS,
}: {
  sessionId: string
  standalone?: boolean
  /**
   * Return to the trace list. Omitted in the standalone window, which has no
   * list to go back to.
   */
  onBack?: () => void
  pollIntervalMs?: number
}) {
  const t = useTranslation()
  const errorDetailId = useId()
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  const storedSessionTitle = useSessionStore((s) => s.sessions.find((session) => session.id === sessionId)?.title)
  const sessionTitle = storedSessionTitle && !isPlaceholderSessionTitle(storedSessionTitle)
    ? storedSessionTitle
    : undefined
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [request, setRequest] = useState<TraceRequest>({ sessionId, connection, page: {} })
  const tracePage = request.page
  const live = !tracePage.offset && !tracePage.scanCursor
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [clockNowMs, setClockNowMs] = useState(() => Date.now())
  const panesRef = useRef<HTMLDivElement>(null)
  const lastSpanIdRef = useRef<string | null>(null)

  // Reset before rendering children or starting a read with another owner's cursor.
  if (request.sessionId !== sessionId || request.connection !== connection) {
    setRequest({ sessionId, connection, page: {} })
    setState({ status: 'loading' })
    setLastLoadedAt(null)
    setRefreshing(false)
    if (request.sessionId !== sessionId || !live) setSelectedId(null)
  }

  useEffect(() => {
    const controller = new AbortController()
    const cancelled = () => controller.signal.aborted || request.connection.aborted
    let loadedMessages: MessageEntry[] | undefined
    let loadedMessageSignature: string | null | undefined
    let loadInFlight = false
    let revisionPollingAvailable = live
    let currentRevision: number | undefined
    let currentRevisionToken: string | undefined
    let revisionRequestGeneration = 0
    let snapshotSignature: string | null = null

    const load = async (silent: boolean) => {
      if (cancelled() || loadInFlight) return
      loadInFlight = true
      if (!silent) setState({ status: 'loading' })
      try {
        let pendingRevision: number | undefined
        let pendingRevisionKey: string | undefined
        if (silent && revisionPollingAvailable) {
          try {
            const requestGeneration = ++revisionRequestGeneration
            const revision = await tracesApi.getRevision(
              sessionId,
              currentRevision,
              currentRevisionToken,
              { signal: controller.signal },
            )
            if (cancelled() || requestGeneration !== revisionRequestGeneration || revision.sessionId !== sessionId) return
            if (!revision.changed) {
              currentRevision = revision.revision
              currentRevisionToken = revision.revisionToken
              return
            }
            pendingRevision = revision.revision
            pendingRevisionKey = traceRevisionKey(revision)
          } catch {
            if (cancelled()) return
            // Older sidecars keep the previous full-snapshot polling behavior.
            revisionPollingAvailable = false
          }
        }

        if (silent) setRefreshing(true)
        const trace = await sessionsApi.getTrace(sessionId, { signal: controller.signal }, request.page)
        if (cancelled()) return
        if (!isTraceSessionData(trace) || trace.sessionId !== sessionId) {
          throw new Error(t('trace.snapshotEmpty'))
        }
        if (!silent && revisionPollingAvailable) {
          const requestGeneration = ++revisionRequestGeneration
          void tracesApi.getRevision(sessionId, undefined, undefined, { signal: controller.signal }).then((revision) => {
            if (cancelled() || requestGeneration !== revisionRequestGeneration || revision.sessionId !== sessionId) return
            currentRevision = revision.revision
            currentRevisionToken = revision.revisionToken
          }).catch(() => {
            if (cancelled() || requestGeneration !== revisionRequestGeneration) return
            revisionPollingAvailable = false
          })
        } else if (pendingRevision !== undefined) {
          currentRevision = pendingRevision
          currentRevisionToken = pendingRevisionKey?.startsWith('token:')
            ? pendingRevisionKey.slice('token:'.length)
            : undefined
        }
        const signature = traceSnapshotSignature(trace)
        if (silent && snapshotSignature === signature) return
        // Trace calls/events often advance without any transcript mutation.
        // Reuse the transcript until its independent revision changes.
        if (!loadedMessages || trace.messageSignature == null || trace.messageSignature !== loadedMessageSignature) {
          const messageResponse = await sessionsApi.getHistoryPage(sessionId, {}, { signal: controller.signal })
            .catch(() => null)
          if (cancelled()) return
          if (messageResponse) {
            // A tail page cannot assign historical calls to their original turns.
            // Keep those calls under session activity instead of inventing an association.
            loadedMessages = messageResponse.page?.historyComplete === false ? [] : messageResponse.messages
            loadedMessageSignature = trace.messageSignature
          }
        }
        snapshotSignature = loadedMessages ? signature : null
        if (!silent && request.positions) setSelectedId(pagePosition(request, trace)?.id ?? null)
        setState({ status: 'ready', trace, messages: loadedMessages ?? [] })
        setClockNowMs(Date.now())
        setLastLoadedAt(new Date().toISOString())
      } catch (error) {
        if (cancelled()) return
        if (!silent) {
          const stale = error instanceof ApiError && error.status === 409 &&
            (error.body as { error?: unknown } | null)?.error === 'TRACE_PAGE_STALE'
          setState({ status: 'error', message: error instanceof Error ? error.message : String(error), stale })
        }
      } finally {
        loadInFlight = false
        if (!cancelled()) setRefreshing(false)
      }
    }

    lastSpanIdRef.current = null
    void load(false)
    // Only the first page follows the live revision stream.
    const interval = live ? window.setInterval(() => void load(true), pollIntervalMs) : undefined

    return () => {
      controller.abort()
      window.clearInterval(interval)
    }
  }, [sessionId, pollIntervalMs, t, request, live])

  const loadPage = (next: TraceRequest) => {
    setState({ status: 'loading' })
    setRequest(next)
  }

  const refresh = () => {
    setSelectedId(null)
    loadPage({ sessionId, connection, page: {} })
  }

  const openWindow = () => {
    const host = getDesktopHost()
    if (host.trace) {
      void host.trace.openWindow(sessionId)
      return
    }
    window.open(buildTraceWindowUrl(sessionId), '_blank', 'noopener,noreferrer')
  }

  const readyState = state.status === 'ready' ? state : null
  const position = readyState && pagePosition(request, readyState.trace)
  useEffect(() => {
    const tree = panesRef.current?.querySelector<HTMLElement>('[role="tree"]')
    if (!tree || !position) return
    tree.scrollTop = position.scrollTop
    if (position.id && document.activeElement === document.body) {
      tree.querySelector<HTMLElement>(`[data-span-id="${CSS.escape(position.id)}"]`)?.focus({ preventScroll: true })
    }
  }, [position])
  const viewModel = useMemo(
    () => readyState
      ? buildTraceViewModel(readyState.trace, readyState.messages, { now: new Date(clockNowMs).toISOString() })
      : null,
    [readyState, clockNowMs],
  )

  useEffect(() => {
    if (!viewModel) return
    if (viewModel.diagnosis.pendingModelCalls === 0 && viewModel.diagnosis.pendingToolCalls === 0) return
    const timer = window.setInterval(() => setClockNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [viewModel?.diagnosis.pendingModelCalls, viewModel?.diagnosis.pendingToolCalls])

  useEffect(() => {
    if (!viewModel) return
    const lastSpanId = viewModel.orderedSpanIds.at(-1) ?? null
    setSelectedId((current) => {
      // Follow the live tail only when the user was already reading the tail.
      if (current && current === lastSpanIdRef.current && lastSpanId && current !== lastSpanId) {
        lastSpanIdRef.current = lastSpanId
        return lastSpanId
      }
      lastSpanIdRef.current = lastSpanId
      if (current && viewModel.spansById.has(current)) return current
      return viewModel.rootId
    })
  }, [viewModel])

  if (state.status === 'loading') {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--color-surface)]">
        <TraceHeader
          sessionId={sessionId}
          live={live}
          title={sessionTitle ?? t('session.untitled')}
          standalone={standalone}
          onBack={onBack}
          onOpenWindow={openWindow}
          onRefresh={refresh}
          refreshing={refreshing}
          updatedAt={lastLoadedAt}
        />
        <TraceSkeleton />
      </div>
    )
  }

  if (state.status === 'error') {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--color-surface)]">
        <TraceHeader
          sessionId={sessionId}
          live={live}
          title={sessionTitle ?? t('session.untitled')}
          standalone={standalone}
          onBack={onBack}
          onOpenWindow={openWindow}
          onRefresh={refresh}
          refreshing={refreshing}
          updatedAt={lastLoadedAt}
        />
        <div className="flex flex-1 items-center justify-center p-8">
          <div role="alert" className="min-w-0 max-w-md rounded-[var(--radius-xl)] border border-[var(--color-error)] bg-[var(--color-error-container)] px-6 py-5 [overflow-wrap:anywhere]">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--color-on-error-container)]">
              <AlertTriangle size={14} strokeWidth={2} />
              {t('trace.loadFailed')}
            </div>
            <p id={errorDetailId} className="mt-2 text-sm text-[var(--color-on-error-container)]">{state.message}</p>
            <Button
              variant="secondary"
              size="base"
              className="mt-4"
              aria-describedby={errorDetailId}
              onClick={state.stale ? refresh : () => loadPage({ ...request })}
              icon={<RefreshCw size={14} strokeWidth={2} />}
            >
              {t(state.stale ? 'trace.windowFirst' : 'common.retry')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const { trace, messages } = state
  const titleCandidate = sessionTitle ?? trace.session?.title
  const resolvedTitle = titleCandidate && !isPlaceholderSessionTitle(titleCandidate)
    ? titleCandidate
    : t('session.untitled')
  if (!viewModel) {
    return <TraceEmpty />
  }

  const hasTraceContent = trace.calls.length > 0 || (trace.events?.length ?? 0) > 0 || messages.length > 0
  const nextScanCursor = trace.window?.nextScanCursor
  const selectedSpan = selectedId ? viewModel.spansById.get(selectedId) : undefined
  const activeSpan = selectedSpan ?? viewModel.spansById.get(viewModel.rootId) ?? viewModel.spans[0] ?? null
  // An open record follows its own content, not the session revision. A sibling
  // span arriving must not clear and refetch the record the reader is looking at.
  const detailRevisionKey = spanContentKey(activeSpan, tracePage.scanCursor)
  // The overview reads the opening call, so it must use that call's content key.
  // A different key misses the detail cache and refetches the same body.
  const overviewRevisionKey = spanContentKey(
    viewModel.spans.find((span) => span.kind === 'llm') ?? null,
    tracePage.scanCursor,
  )
  const movePage = (direction: -1 | 1) => {
    if (!trace.window) return
    const { offset, limit, revisionToken } = trace.window
    const next = Math.max(0, offset + direction * limit)
    const rows = new Map(request.positions?.revisionToken === revisionToken ? request.positions.rows : undefined)
    const tree = panesRef.current?.querySelector<HTMLElement>('[role="tree"]')
    rows.set(offset, { id: selectedId, scrollTop: tree?.scrollTop ?? 0 })
    // Offset zero is live only in the first segment. Never pin live polls to an old revision.
    const page = next || tracePage.scanCursor ? { ...tracePage, offset: next, revisionToken } : {}
    loadPage({ sessionId, connection, page, positions: { revisionToken, rows } })
  }

  return (
    <div data-trace-session="" className="flex min-h-0 flex-1 flex-col bg-[var(--color-surface)] text-[var(--color-text-primary)]">
      {standalone && <StandaloneTraceFind key={sessionId} />}
      <TraceHeader
        sessionId={sessionId}
        live={live}
        title={resolvedTitle}
        trace={trace}
        viewModel={viewModel}
        standalone={standalone}
        onBack={onBack}
        onOpenWindow={openWindow}
        onRefresh={refresh}
        refreshing={refreshing}
        updatedAt={lastLoadedAt}
      />
      {trace.window && (
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border)] px-4 py-2 text-xs" role="status">
          <span>{t('trace.windowNotice')}</span>
          <span>{trace.window.offset + 1}–{trace.window.offset + Math.max(trace.calls.length, trace.events?.length ?? 0)} / {Math.max(trace.window.totalCalls, trace.window.totalEvents)}</span>
          {(trace.window.state === 'limited' || trace.window.oversizedRecords > 0) && <span>{t('trace.windowLimited')}</span>}
          <Button size="sm" variant="ghost" disabled={live} onClick={refresh}>{t('trace.windowFirst')}</Button>
          <Button size="sm" variant="ghost" disabled={!trace.window.offset} onClick={() => movePage(-1)}>{t('trace.windowPrevious')}</Button>
          <Button size="sm" variant="ghost" disabled={!trace.window.hasMore} onClick={() => movePage(1)}>{t('trace.windowNext')}</Button>
          {nextScanCursor && <Button size="sm" variant="ghost" onClick={() => {
            setSelectedId(null)
            loadPage({ sessionId, connection, page: { scanCursor: nextScanCursor } })
          }}>{t('trace.windowScanNext')}</Button>}
        </div>
      )}
      <DiagnosisBanner viewModel={viewModel} onSelect={setSelectedId} />
      {hasTraceContent && activeSpan ? (
        <div ref={panesRef} className="flex min-h-0 flex-1 flex-col">
          <TraceSectionStateProvider scopeId={sessionId} continuous={activeSpan.kind === 'llm'} inset>
            <TraceSplitLayout
              tree={
                <TraceTree
                  viewModel={viewModel}
                  selectedId={activeSpan.id}
                  onSelect={setSelectedId}
                />
              }
              detail={
                <TraceDetail
                  span={activeSpan}
                  viewModel={viewModel}
                  sessionId={sessionId}
                  revisionKey={detailRevisionKey}
                  overviewRevisionKey={overviewRevisionKey}
                  onSelect={setSelectedId}
                />
              }
            />
          </TraceSectionStateProvider>
        </div>
      ) : (
        <TraceEmpty />
      )}
    </div>
  )
}

// A standalone trace runs outside AppShell. Tabs use the shell's shortcut and bar.
function StandaloneTraceFind() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return
      if (event.key === 'Escape') {
        setOpen(false)
        return
      }
      if (event.key.toLowerCase() !== 'f' || event.shiftKey || event.altKey) return
      const primary = detectPlatform() === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (!primary) return
      event.preventDefault()
      setOpen(true)
      document.querySelector<HTMLInputElement>('[data-find-bar] input')?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  return <FindInPageModal open={open} onClose={() => setOpen(false)} />
}

function spanContentKey(span: TraceSpan | null, scanCursor?: string): string | undefined {
  if (!span) return undefined
  const call = span.call
  if (call) {
    return [
      scanCursor ?? '',
      call.id,
      call.status ?? span.status,
      call.completedAt ?? '',
      call.durationMs ?? '',
      call.request.body.sha256,
      call.response?.body.sha256 ?? '',
      call.error?.name ?? '',
      call.error?.message ?? '',
    ].join(':')
  }
  return [
    span.id,
    span.status,
    span.completedAt ?? '',
    span.durationMs ?? '',
  ].join(':')
}

function traceRevisionKey(revision: {
  revision: number
  revisionToken?: string
}): string {
  return revision.revisionToken
    ? `token:${revision.revisionToken}`
    : `legacy:${revision.revision}`
}

function TraceHeader({
  sessionId,
  live,
  title,
  trace,
  viewModel,
  standalone,
  onBack,
  onOpenWindow,
  onRefresh,
  refreshing = false,
  updatedAt,
}: {
  sessionId: string
  live: boolean
  title: string
  trace?: TraceSessionData
  viewModel?: TraceViewModel | null
  standalone?: boolean
  onBack?: () => void
  onOpenWindow?: () => void
  onRefresh?: () => void
  refreshing?: boolean
  updatedAt?: string | null
}) {
  const t = useTranslation()
  const summary = trace?.summary
  const models = summary?.models.map((model) => `${model.model} x${model.calls}`).join(', ')
  const diagnosisStatus = viewModel?.diagnosis.status

  return (
    <header
      className="@container flex shrink-0 items-center justify-between gap-3.5 border-b border-[var(--color-border)] px-6 py-4"
      data-testid="trace-header"
    >
      <div className="flex min-w-0 items-center gap-3.5">
        {/*
          A trace tab is a drill-down, so it owes the reader a way back up. The
          hairline separates this navigation affordance from the identity block
          beside it, the way a breadcrumb separates from a page title.
        */}
        {onBack ? (
          <div className="flex shrink-0 items-center gap-3.5">
            <Button
              variant="ghost"
              size="base"
              onClick={onBack}
              icon={<ArrowLeft size={15} strokeWidth={2} aria-hidden="true" />}
              data-testid="trace-back"
            >
              {t('trace.backToList')}
            </Button>
            <span className="h-6 w-px bg-[var(--color-border)]" aria-hidden="true" />
          </div>
        ) : null}
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-brand-soft)] text-[var(--color-on-brand-soft)]">
          <RadioTower size={17} strokeWidth={1.8} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <h1
              className="min-w-0 truncate text-[18px] font-semibold tracking-tight text-[var(--color-text-primary)]"
              style={{ fontFamily: 'var(--font-headline)' }}
              title={title}
            >
              {title}
            </h1>
            {live && <LiveBadge />}
            {diagnosisStatus ? <DiagnosisDot status={diagnosisStatus} /> : null}
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-1.5 font-mono text-[13px] text-[var(--color-text-tertiary)]">
            <span className="max-w-[280px] truncate">{sessionId}</span>
            {updatedAt ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{t('trace.updatedAt')} {formatClockTime(updatedAt)}</span>
              </>
            ) : null}
          </div>
        </div>
      </div>
      <div className="flex min-w-0 max-w-[55%] items-center gap-3.5">
        {summary ? (
          <div className="hidden min-w-0 items-center gap-3.5 @[1024px]:flex">
            <MetaChip label={t('trace.apiCalls')} value={String(summary.apiCalls)} />
            {summary.failedCalls > 0 ? (
              <MetaChip label={t('trace.failedCalls')} value={String(summary.failedCalls)} tone="danger" />
            ) : null}
            <MetaChip label={t('trace.modelTime')} value={formatDurationMs(summary.totalDurationMs)} />
            <MetaChip
              label={t('trace.tokens')}
              value={formatTokenCount(summary.totalInputTokens + summary.totalOutputTokens)}
            />
            {models && (
              <div className="flex min-w-0 flex-1 overflow-hidden">
                <MetaChip label={t('trace.models')} value={models} title={models} />
              </div>
            )}
          </div>
        ) : null}
        <div className="flex shrink-0 items-center gap-1.5">
          <CopyButton
            text={sessionId}
            label={t('trace.copySessionId')}
            copiedLabel={t('common.copied')}
            failedLabel={t('common.copyFailed')}
            displayLabel={<Copy size={16} strokeWidth={2} />}
            displayCopiedLabel={<CheckCircle2 size={16} strokeWidth={2} />}
            displayFailedLabel={<CircleAlert size={16} strokeWidth={1.75} aria-hidden="true" />}
            // Mirrors IconButton size="md" tone="secondary" bordered, so this
            // sits flush with the two IconButtons beside it. CopyButton owns its
            // own copied/reset state, so it cannot be swapped for IconButton.
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--color-border)] text-[var(--color-text-secondary)] transition-colors duration-150 hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
          />
          <IconButton
            size="md"
            tone="secondary"
            bordered
            label={t('trace.refresh')}
            onClick={onRefresh}
            icon={<RefreshCw size={16} strokeWidth={2} className={refreshing ? 'animate-spin' : ''} />}
          />
          {!standalone ? (
            <IconButton
              size="md"
              tone="secondary"
              bordered
              label={t('trace.openWindow')}
              onClick={onOpenWindow}
              icon={<ExternalLink size={16} strokeWidth={2} />}
            />
          ) : null}
        </div>
      </div>
    </header>
  )
}

function DiagnosisDot({ status }: { status: TraceViewModel['diagnosis']['status'] }) {
  const tone = status === 'blocked' ? 'danger' : status === 'attention' ? 'warning' : 'success'
  return <StatusDot tone={tone} size="md" pulse />
}

function DiagnosisBanner({
  viewModel,
  onSelect,
}: {
  viewModel: TraceViewModel
  onSelect: (spanId: string) => void
}) {
  const t = useTranslation()
  const diagnosis = viewModel.diagnosis
  if (diagnosis.status !== 'attention' && diagnosis.status !== 'blocked') return null

  const focusSpan = diagnosis.focusSpanId ? viewModel.spansById.get(diagnosis.focusSpanId) : undefined
  const evidenceSpans = diagnosis.evidenceSpanIds
    .map((spanId) => viewModel.spansById.get(spanId))
    .filter((span): span is TraceSpan => !!span)
    .slice(0, 3)
  // Warning-bar recipe from the redesign spec: `-container` fill, matching
  // `on-*-container` ink, same-tone hairline. No alpha modifiers — Safari 15
  // drops the color function they compile to.
  const toneClass = diagnosis.status === 'blocked'
    ? 'border-[var(--color-error)] bg-[var(--color-error-container)] text-[var(--color-on-error-container)]'
    : 'border-[var(--color-warning)] bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]'

  return (
    <section className={`flex shrink-0 items-center gap-2.5 border-b px-6 py-2 ${toneClass}`} data-testid="trace-diagnosis">
      <StatusPill status={diagnosis.status === 'blocked' ? 'error' : 'pending'} />
      <span className="min-w-0 truncate text-[13px] font-semibold">
        {diagnosisReasonLabel(diagnosis.reason, t)}
      </span>
      {focusSpan ? (
        <Button
          variant="secondary"
          size="xs"
          className="shrink-0"
          onClick={() => onSelect(focusSpan.id)}
        >
          {t('trace.focus')}
        </Button>
      ) : null}
      <div className="ml-auto flex min-w-0 items-center justify-end gap-1.5 overflow-hidden">
        {evidenceSpans.map((span) => (
          <Button
            key={span.id}
            variant="secondary"
            size="xs"
            className="max-w-[200px]"
            onClick={() => onSelect(span.id)}
            icon={<TypeIcon span={span} size={13} />}
          >
            <span className="truncate">{spanDisplayTitle(span, t)}</span>
          </Button>
        ))}
      </div>
    </section>
  )
}

function diagnosisReasonLabel(reason: TraceViewModel['diagnosis']['reason'], t: TraceTranslator): string {
  switch (reason) {
    case 'model_error': return t('trace.diagnosis.modelError')
    case 'tool_error': return t('trace.diagnosis.toolError')
    case 'event_error': return t('trace.diagnosis.eventError')
    case 'pending_model': return t('trace.diagnosis.pendingModel')
    case 'pending_tool': return t('trace.diagnosis.pendingTool')
    case 'waiting_for_agent': return t('trace.diagnosis.waitingForAgent')
    case 'empty': return t('trace.diagnosis.empty')
    default: return t('trace.diagnosis.healthy')
  }
}

function TraceSkeleton() {
  const t = useTranslation()
  return (
    <SkeletonGroup label={t('common.loading')} className="flex min-h-0 flex-1 flex-col motion-reduce:animate-none">
      <TraceSplitLayout
        loading
        tree={
          <div className="min-h-0 flex-1 overflow-hidden bg-[var(--color-surface-container-low)]">
            <div className="border-b border-[var(--color-border)] px-4 pb-2.5 pt-3.5">
              <Skeleton height="2rem" radius="md" />
              <Skeleton height="1.75rem" className="mt-2.5 max-w-48" />
            </div>
            <div className="flex h-[33px] items-center border-b border-[var(--color-border)] px-4">
              <Skeleton width="55%" tone="strong" />
            </div>
            {Array.from({ length: 10 }, (_, index) => (
              <div key={index} className="flex h-[34px] items-center px-4">
                <Skeleton width="75%" />
              </div>
            ))}
          </div>
        }
        detail={
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <div className="border-b border-[var(--color-border)] px-6 py-4">
              <Skeleton height="27px" className="max-w-64" />
              <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5 text-[13px]">
                <Skeleton height="1.5em" className="w-24 max-w-full" />
                <Skeleton height="1.5em" className="w-32 max-w-full" />
                <Skeleton height="1.5em" className="w-32 max-w-full" />
              </div>
            </div>
            <div className="grid max-w-[960px] grid-cols-2 gap-x-6 gap-y-4 px-6 py-5 md:grid-cols-3">
              {Array.from({ length: 8 }, (_, index) => (
                <div key={index} className="space-y-1">
                  <Skeleton width="60%" height="1.5em" className="text-[11px]" />
                  <Skeleton width="40%" height="1.5em" className="text-[15px]" tone="strong" />
                </div>
              ))}
            </div>
          </div>
        }
      />
    </SkeletonGroup>
  )
}

function TraceEmpty() {
  const t = useTranslation()
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <EmptyState
        className="max-w-sm"
        headingLevel={2}
        icon={<RadioTower size={20} strokeWidth={2} />}
        title={t('trace.emptyTitle')}
        description={t('trace.emptyBody')}
      />
    </div>
  )
}

function traceSnapshotSignature(trace: TraceSessionData): string {
  return JSON.stringify({
    window: trace.window,
    summary: trace.summary,
    messageSignature: trace.messageSignature ?? null,
    calls: trace.calls.map((call) => ({
      id: call.id,
      status: call.status,
      completedAt: call.completedAt,
      durationMs: call.durationMs,
      usage: call.usage,
      responseStatus: call.response?.status,
      requestSha256: call.request.body.sha256,
      responseSha256: call.response?.body.sha256,
      error: call.error ? { name: call.error.name, message: call.error.message, code: call.error.code } : null,
    })),
    events: (trace.events ?? []).map((event) => ({
      id: event.id,
      timestamp: event.timestamp,
      phase: event.phase,
      severity: event.severity,
      callId: event.callId,
      message: event.message,
    })),
  })
}

function isTraceSessionData(value: unknown): value is TraceSessionData {
  return !!value &&
    typeof value === 'object' &&
    'sessionId' in value &&
    'summary' in value &&
    Array.isArray((value as { calls?: unknown }).calls)
}
