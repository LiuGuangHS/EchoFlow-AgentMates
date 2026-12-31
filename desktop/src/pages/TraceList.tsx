import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { CircleAlert, ExternalLink, RefreshCw, Trash2, Workflow } from 'lucide-react'
import { tracesApi } from '../api/traces'
import { useTranslation } from '../i18n'
import { isPlaceholderSessionTitle } from '@/lib/sessionTitle'
import { isTouchH5Document } from '@/lib/touchH5'
import { SettingsHelp } from '@/components/settings/SettingsHelp'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { SearchField } from '@/components/ui/SearchField'
import { SkeletonRows } from '@/components/ui/Skeleton'
import { Switch } from '@/components/ui/Switch'
import { formatDurationMs, formatTokenCount } from '../lib/trace/formatters'
import { getDesktopHost } from '../lib/desktopHost'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import { buildTraceWindowUrl } from '../lib/traceLaunch'
import { openTraceDetail } from '../lib/traceNavigation'
import type { TraceSessionList, TraceSessionListItem } from '../types/trace'

type TraceListState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: TraceSessionList; pageError?: string; refreshError?: string }

type LoadMode = 'initial' | 'append' | 'refresh' | 'poll'

const POLL_MS = 5_000
const PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 250
const MAX_MODEL_CHIPS = 2

export function TraceList() {
  const t = useTranslation()
  const touch = isTouchH5Document()
  const [state, setState] = useState<TraceListState>({ status: 'loading' })
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<'refresh' | 'append' | null>(null)
  const [savingCapture, setSavingCapture] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<TraceSessionListItem | null>(null)
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deleteErrorId = useId()
  const activeRequest = useRef<AbortController | null>(null)
  const refreshAfterChange = useRef<(() => void) | null>(null)
  const host = getDesktopHost()
  const traceCapture = useSettingsStore((s) => s.traceCapture)
  const setTraceCaptureEnabled = useSettingsStore((s) => s.setTraceCaptureEnabled)
  const addToast = useUIStore((s) => s.addToast)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(queryInput.trim())
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [queryInput])

  const load = useCallback(async (mode: LoadMode = 'initial', loaded = 0) => {
    if (mode === 'poll' && activeRequest.current) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    const append = mode === 'append'
    const offset = append ? loaded : 0
    const limit = append ? PAGE_SIZE : Math.max(PAGE_SIZE, loaded)
    try {
      setPending(mode === 'refresh' || mode === 'append' ? mode : null)
      if (mode === 'initial') setState({ status: 'loading' })
      const request = { signal: controller.signal }
      let page = await tracesApi.list({ limit, offset, query }, request)
      const traces = [...page.traces]
      while (!append && traces.length < Math.min(loaded, page.total)) {
        if (controller.signal.aborted) return
        if (!page.traces.length) throw new Error(t('trace.list.loadFailed'))
        const remaining = Math.min(loaded, page.total) - traces.length
        page = await tracesApi.list({ limit: remaining, offset: traces.length, query }, request)
        traces.push(...page.traces)
      }
      if (controller.signal.aborted || activeRequest.current !== controller) return
      setState((previous) => {
        const rows = append && previous.status === 'ready' ? [...previous.data.traces, ...traces] : traces
        return {
          status: 'ready',
          data: { ...page, traces: rows },
        }
      })
    } catch (error) {
      if (controller.signal.aborted || activeRequest.current !== controller) return
      const message = error instanceof Error && error.message ? error.message : t('trace.list.loadFailed')
      setState((previous) => {
        if (previous.status !== 'ready') return { status: 'error', message }
        return append
          ? { status: 'ready', data: previous.data, pageError: message }
          : { status: 'ready', data: previous.data, refreshError: message }
      })
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null
        setPending(null)
      }
    }
  }, [query, t])

  const data = state.status === 'ready' ? state.data : null
  const loaded = data?.traces.length ?? 0
  const storageDir = data?.storageDir ?? traceCapture.storageDir
  const captureEnabled = data && !savingCapture ? data.settings.enabled : traceCapture.enabled
  const captureStatus = captureEnabled ? t('trace.list.collecting') : t('trace.list.paused')
  const refresh = useCallback(() => void load('refresh', loaded), [load, loaded])

  useLayoutEffect(() => {
    refreshAfterChange.current = refresh
    return () => { refreshAfterChange.current = null }
  }, [refresh])

  const toggleTraceCapture = async (enabled: boolean) => {
    setSavingCapture(true)
    try {
      await setTraceCaptureEnabled(enabled)
      const saved = useSettingsStore.getState().traceCapture
      setState((previous) => previous.status === 'ready'
        ? { ...previous, data: { ...previous.data, settings: saved, storageDir: saved.storageDir } }
        : previous)
      refreshAfterChange.current?.()
    } catch {
      // The store already rolled the flag back; say why instead of leaving the
      // toggle looking like it took.
      addToast({ type: 'error', message: t('trace.list.captureSaveFailed') })
    } finally {
      setSavingCapture(false)
    }
  }

  useEffect(() => {
    void load()
    return () => {
      activeRequest.current?.abort()
      activeRequest.current = null
    }
  }, [load])

  useEffect(() => {
    if (state.status !== 'ready' || state.pageError || !state.data.settings.enabled) return
    const timer = window.setInterval(() => void load('poll', loaded), POLL_MS)
    return () => window.clearInterval(timer)
  }, [load, loaded, state])

  const summary = useMemo(() => {
    if (!data) return null
    const modelNames = new Set<string>()
    let apiCalls = 0
    let failedCalls = 0
    for (const item of data.traces) {
      apiCalls += item.summary.apiCalls
      failedCalls += item.summary.failedCalls
      for (const model of item.summary.models) modelNames.add(model.model)
    }
    return { apiCalls, failedCalls, models: modelNames.size }
  }, [data])

  const confirmDelete = async () => {
    if (!deleteTarget || deletingSessionId) return
    const { sessionId } = deleteTarget
    setDeletingSessionId(sessionId)
    setDeleteError(null)
    try {
      const result = await tracesApi.deleteSession(sessionId)
      if (result.deleted) {
        setState((previous) => {
          if (previous.status !== 'ready') return previous
          const traces = previous.data.traces.filter((trace) => trace.sessionId !== sessionId)
          if (traces.length === previous.data.traces.length) return previous
          return {
            status: 'ready',
            data: { ...previous.data, traces, total: previous.data.total - 1 },
          }
        })
      }
      setDeleteTarget(null)
      refreshAfterChange.current?.()
    } catch (error) {
      setDeleteError(error instanceof Error && error.message ? error.message : t('trace.list.deleteFailed'))
    } finally {
      setDeletingSessionId(null)
    }
  }

  return (
    <>
      <div className="@container min-w-0 bg-[var(--color-surface)] [overflow-wrap:anywhere]">
        <SettingsPageHeader
          title={(
            <span className="flex flex-wrap items-center gap-2">
              {t('trace.list.title')}
              {data && (
                <Badge tone={captureEnabled ? 'info' : 'neutral'} size="sm" pill={false}>
                  {captureStatus}
                </Badge>
              )}
            </span>
          )}
          action={(
            <Switch
              size="sm"
              checked={captureEnabled}
              disabled={savingCapture}
              onChange={(enabled) => void toggleTraceCapture(enabled)}
              label={t('settings.general.traceEnabled')}
              labelAdornment={(
                <SettingsHelp
                  title={t('settings.help.trace.title')}
                  entries={[
                    { label: t('settings.help.label.what'), body: t('settings.help.trace.what') },
                    {
                      label: captureStatus,
                      body: captureEnabled ? t('settings.general.traceHintOn') : t('settings.general.traceHintOff'),
                    },
                  ]}
                  closeLabel={t('common.close')}
                />
              )}
            />
          )}
        />
        <span className="mt-1.5 block min-h-4 truncate font-mono text-xs text-[var(--color-text-tertiary)]" title={storageDir}>
          {storageDir}
        </span>

        <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-x-5 gap-y-2.5 border-b border-[var(--color-border)] pb-3">
          <div role="search" aria-label={t('trace.list.title')} className="flex min-w-0 flex-1 basis-80 items-center gap-2 @[760px]:max-w-md">
            <SearchField
              size={touch ? 'xl' : 'md'}
              value={queryInput}
              onChange={setQueryInput}
              label={t('trace.list.searchPlaceholder')}
              clearLabel={t('common.clearSearch')}
              placeholder={t('trace.list.searchPlaceholder')}
              containerClassName="flex-1"
            />
            <IconButton
              size={touch ? '2xl' : 'md'}
              label={t('trace.refresh')}
              icon={<RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />}
              tone="secondary"
              bordered
              loading={pending === 'refresh'}
              onClick={refresh}
            />
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1">
            <MetaChip label={t('trace.list.sessions')} value={data?.total} />
            <MetaChip label={t('trace.apiCalls')} value={summary?.apiCalls} />
            <MetaChip label={t('trace.failedCalls')} value={summary?.failedCalls} tone={summary?.failedCalls ? 'danger' : 'default'} />
            <MetaChip label={t('trace.models')} value={summary?.models} />
          </div>
        </div>
        <div className="min-w-0">
          {state.status === 'loading' && <SkeletonRows label={t('common.loading')} count={6} divided />}
          {state.status === 'error' && (
            <ErrorState
              className="mt-3"
              tone="strong"
              title={t('common.error')}
              detail={state.message}
              onRetry={() => void load()}
              retryLabel={t('common.retry')}
            />
          )}
          {state.status === 'ready' && state.refreshError && (
            <ErrorState
              className="my-2"
              size="sm"
              title={t('trace.list.loadFailed')}
              detail={state.refreshError === t('trace.list.loadFailed') ? undefined : state.refreshError}
              onRetry={refresh}
              retryLabel={t('common.retry')}
            />
          )}
          {state.status === 'ready' && (
            <TraceRows
              filtered={query.length > 0}
              traces={state.data.traces}
              total={state.data.total}
              loadingMore={pending === 'append'}
              pageError={state.pageError}
              deletingSessionId={deletingSessionId}
              onLoadMore={() => void load('append', loaded)}
              onOpenWindow={(sessionId) => {
                // Matches TraceSession's own header button: outside the desktop
                // shell there is no native window to ask for, so fall back to a
                // browser tab rather than leaving the control dead.
                if (host.trace) {
                  void host.trace.openWindow(sessionId)
                  return
                }
                window.open(buildTraceWindowUrl(sessionId), '_blank', 'noopener,noreferrer')
              }}
              onDelete={setDeleteTarget}
            />
          )}
        </div>
      </div>
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => {
          if (deletingSessionId) return
          setDeleteTarget(null)
          setDeleteError(null)
        }}
        onConfirm={confirmDelete}
        title={t('trace.list.deleteConfirmTitle')}
        body={deleteTarget && (
          <div className="text-sm leading-6 text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
            <p>{t('trace.list.deleteConfirmBody', { title: getTraceTitle(deleteTarget, t) })}</p>
            {deleteError && <p id={deleteErrorId} role="alert" className="mt-2 text-[var(--color-error)]">{deleteError}</p>}
          </div>
        )}
        confirmLabel={t('common.delete')}
        confirmDescribedBy={deleteError ? deleteErrorId : undefined}
        cancelLabel={t('common.cancel')}
        loading={deletingSessionId !== null}
      />
    </>
  )
}

function TraceRows({
  filtered,
  loadingMore,
  pageError,
  onLoadMore,
  traces,
  total,
  onOpenWindow,
  onDelete,
  deletingSessionId,
}: {
  filtered: boolean
  loadingMore: boolean
  pageError?: string
  onLoadMore: () => void
  traces: TraceSessionListItem[]
  total: number
  onOpenWindow: (sessionId: string) => void
  onDelete: (trace: TraceSessionListItem) => void
  deletingSessionId: string | null
}) {
  const t = useTranslation()
  const pageErrorId = useId()
  const touch = isTouchH5Document()

  if (traces.length === 0 && total === 0) {
    return (
      <div className="flex justify-center py-8">
        <EmptyState
          className="w-full max-w-md"
          headingLevel={3}
          icon={<Workflow size={20} strokeWidth={1.75} aria-hidden="true" />}
          title={filtered ? t('trajectory.search.noResults') : t('trace.list.emptyTitle')}
          description={filtered ? t('trajectory.search.noResultsHint') : t('trace.list.emptyBody')}
        />
      </div>
    )
  }

  return (
    <>
      <div className="divide-y divide-[var(--color-border)]" role="list">
        {traces.map((trace) => (
          <TraceRow
            key={trace.sessionId}
            touch={touch}
            trace={trace}
            onOpenWindow={onOpenWindow}
            onDelete={onDelete}
            isDeleting={deletingSessionId === trace.sessionId}
          />
        ))}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-t border-[var(--color-border)] py-3 text-xs text-[var(--color-text-tertiary)]">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span>{t('trace.list.loadedCount', { shown: traces.length, total })}</span>
          {pageError && (
            <span id={pageErrorId} role="alert" className="min-w-0 text-[var(--color-error)]">
              {pageError}
            </span>
          )}
        </div>
        {traces.length < total && (
          <Button
            size="sm"
            variant="secondary"
            className={touch ? 'min-h-11' : undefined}
            onClick={onLoadMore}
            disabled={loadingMore}
            aria-describedby={pageError ? pageErrorId : undefined}
          >
            {loadingMore ? t('common.loading') : pageError ? t('common.retry') : t('trace.list.loadMore')}
          </Button>
        )}
      </div>
    </>
  )
}

function TraceRow({
  touch,
  trace,
  onOpenWindow,
  onDelete,
  isDeleting,
}: {
  touch: boolean
  trace: TraceSessionListItem
  onOpenWindow: (sessionId: string) => void
  onDelete: (trace: TraceSessionListItem) => void
  isDeleting: boolean
}) {
  const t = useTranslation()
  const title = getTraceTitle(trace, t)
  const updatedAt = trace.summary.updatedAt ?? trace.fileUpdatedAt
  // The tab is titled with the session alone; the tab bar's trace glyph says
  // what kind of tab it is, so a prefix here would only eat the visible width.
  const open = () => openTraceDetail(trace.sessionId, title)
  const failedCalls = trace.summary.failedCalls
  const visibleModels = trace.summary.models.slice(0, MAX_MODEL_CHIPS)
  const hiddenModels = trace.summary.models.slice(MAX_MODEL_CHIPS)
  const totalTokens = trace.summary.totalInputTokens + trace.summary.totalOutputTokens
  const timestamp = formatUpdatedAt(updatedAt)
  const actionSize = touch ? '2xl' : 'md'

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    open()
  }

  return (
    <div
      role="listitem"
      aria-label={title}
      className="trace-list-row-cv grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 pr-1 transition-colors hover:bg-[var(--color-surface-hover)] focus-within:bg-[var(--color-surface-hover)] motion-reduce:transition-none"
    >
      <button
        type="button"
        onClick={open}
        onKeyDown={onKeyDown}
        className="grid min-h-14 min-w-0 cursor-pointer grid-cols-1 items-center gap-x-4 gap-y-2 self-stretch rounded-[var(--radius-sm)] py-2 pl-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] @[680px]:grid-cols-[minmax(0,1fr)_16rem]"
      >
        <span className="grid min-w-0 gap-1">
          <span className="flex min-w-0 flex-col gap-x-2 gap-y-1 @[420px]:flex-row @[420px]:items-center">
            <span className="flex min-w-0 items-center gap-1.5">
              <span title={title} className="truncate text-sm font-medium leading-5 text-[var(--color-text-primary)]">
                {title}
              </span>
              {failedCalls > 0 && (
                <span title={t('trace.failedCalls')} className="flex shrink-0 items-center gap-1 text-xs font-medium tabular-nums text-[var(--color-error)]">
                  <CircleAlert size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span className="sr-only">{t('trace.failedCalls')}</span>
                  {failedCalls}
                </span>
              )}
            </span>
            {visibleModels.length > 0 && (
              <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] leading-4 text-[var(--color-text-secondary)] @[420px]:max-w-[52%] @[420px]:shrink-0">
                {visibleModels.map((model) => (
                  <span
                    key={model.model}
                    title={`${model.model} x${model.calls}`}
                    className="truncate rounded-[var(--radius-sm)] bg-[var(--color-surface-container)] px-1.5 py-0.5"
                  >
                    {shortModelName(model.model)}
                  </span>
                ))}
                {hiddenModels.length > 0 && (
                  <span className="shrink-0" title={hiddenModels.map((model) => `${model.model} x${model.calls}`).join('\n')}>
                    +{hiddenModels.length}
                  </span>
                )}
              </span>
            )}
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs leading-4 text-[var(--color-text-tertiary)]">
            <span className="flex min-w-0 flex-1 basis-36 items-center gap-1.5 font-mono">
              <span className="max-w-[48%] truncate only:max-w-full" title={trace.sessionId}>{trace.sessionId}</span>
              {trace.session?.projectPath && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="min-w-0 flex-1 truncate" title={trace.session.projectPath}>{trace.session.projectPath}</span>
                </>
              )}
            </span>
            <span className="tabular-nums" title={timestamp}>{timestamp}</span>
          </span>
        </span>
        <span className="grid min-w-0 grid-cols-3 items-start gap-2 @[680px]:text-right">
          <MetricCell label={t('trace.apiCalls')} value={String(trace.summary.apiCalls)} />
          <MetricCell label={t('trace.modelTime')} value={formatDurationMs(trace.summary.totalDurationMs)} />
          <MetricCell label={t('trace.tokens')} value={formatTokenCount(totalTokens)} exact={String(totalTokens)} />
        </span>
      </button>
      <div className="flex flex-col items-center gap-1 @[420px]:flex-row">
        <IconButton
          size={actionSize}
          tone="muted"
          label={t('trace.openWindow')}
          icon={<ExternalLink size={16} strokeWidth={1.75} aria-hidden="true" />}
          onClick={() => onOpenWindow(trace.sessionId)}
        />
        <IconButton
          size={actionSize}
          tone="muted"
          hoverTone="danger"
          label={t('trace.delete')}
          icon={<Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />}
          disabled={isDeleting}
          onClick={() => onDelete(trace)}
        />
      </div>
    </div>
  )
}

function MetricCell({ label, value, exact }: { label: string; value: string; exact?: string }) {
  return (
    <span className="min-w-0">
      <span className="block font-mono text-[13px] leading-5 text-[var(--color-text-primary)]" title={exact ?? value}>{value}</span>
      <span className="block text-[11px] leading-4 text-[var(--color-text-tertiary)]">{label}</span>
    </span>
  )
}

function MetaChip({ label, value, tone = 'default' }: { label: string; value?: number; tone?: 'default' | 'danger' }) {
  return (
    <div className="flex items-baseline gap-1.5 text-[13px]">
      <span className="text-[var(--color-text-secondary)]">{label}</span>
      <span className={`font-semibold tabular-nums ${tone === 'danger' ? 'text-[var(--color-error)]' : 'text-[var(--color-text-primary)]'}`}>{value ?? '—'}</span>
    </div>
  )
}

function getTraceTitle(trace: TraceSessionListItem, t: ReturnType<typeof useTranslation>): string {
  const title = trace.session?.title
  return title && !isPlaceholderSessionTitle(title) ? title : t('session.untitled')
}

/** `claude-sonnet-4-5-20250929` -> `sonnet-4-5`; non-Claude ids pass through. */
function shortModelName(model: string): string {
  const short = model.replace(/^claude-/i, '').replace(/-\d{8}$/, '')
  return short || model
}

function formatUpdatedAt(value: string | null): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleString()
}
