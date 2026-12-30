import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { subscribeConnection } from '@/api/connectionLifetime'
import type { RunsPageInfo } from '@/api/tasks'
import { isOneTimeTask, useTaskStore } from '../../stores/taskStore'
import { TaskRunSessionButton } from '@/components/tasks/ScheduledTaskCard'
import { useTaskTouchLayout } from './useTaskTouchLayout'
import { useTranslation } from '../../i18n'
import { parseRunOutput } from '../../lib/parseRunOutput'
import type { TaskRun } from '../../types/task'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { IconButton } from '@/components/ui/IconButton'
import { LoadingState } from '@/components/ui/LoadingState'
import { TaskRunStatusBadge } from './TaskRunStatusBadge'

function RunOutput({ run }: { run: TaskRun }) {
  const t = useTranslation()

  // Show error prominently if present. The `/20` + `/28` alpha fills this used
  // are exactly what Safari 15 WebView refuses to parse, so on the desktop
  // shell the box rendered as bare red text with no panel around it.
  if (run.error) {
    return (
      <ErrorState
        size="sm"
        className="mt-2.5"
        title={t('common.error')}
        detail={
          <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{run.error}</span>
        }
      />
    )
  }

  const text = parseRunOutput(run.output || '')

  if (!text) {
    return (
      <Card radius="lg" surface="lowest" padding="none" className="mt-2.5 px-4 py-3 text-xs text-[var(--color-text-tertiary)]">
        {run.sessionId?.trim() ? t('tasks.outputHintSession') : t('tasks.noOutputText')}
      </Card>
    )
  }

  // The handoff's "summary card": a white bordered sheet on the drawer's
  // sunken ground rather than a second tinted inset, so the commit hashes
  // inside it read as chips against a surface instead of two greys stacked.
  return (
    <Card radius="lg" surface="lowest" padding="none" className="mt-2.5 max-h-48 overflow-y-auto px-4 py-3">
      <MarkdownRenderer
        content={text}
        variant="compact"
        className="min-w-0 [overflow-wrap:anywhere]"
      />
    </Card>
  )
}

type Props = {
  id?: string
  taskId: string
  review?: boolean
  onClose: () => void
  refreshKey?: number
}

// A poll can omit an already resolved session. Only reuse the body fields
// the latest summary still advertises, and never combine two different rows.
function withRunDetail(summary: TaskRun, detail?: TaskRun): TaskRun {
  if (!detail || detail.id !== summary.id || detail.taskId !== summary.taskId) return summary
  const sessionId = summary.sessionId?.trim() ? summary.sessionId : detail.sessionId
  if (summary.output !== undefined || summary.error !== undefined) return { ...summary, sessionId }
  return {
    ...summary,
    sessionId,
    review: summary.review ?? detail.review,
    output: summary.hasOutput === false ? undefined : detail.output,
    error: summary.hasError === false ? undefined : detail.error,
  }
}

export function TaskRunsPanel(props: Props) {
  const [connection, reset] = useReducer((value: number) => value + 1, 0)
  useLayoutEffect(() => subscribeConnection(reset), [])
  return <RunHistory key={`${connection}:${props.taskId}`} {...props} />
}

function RunHistory({ id, taskId, review, onClose, refreshKey = 0 }: Props) {
  const t = useTranslation()
  const { fetchTaskRuns, fetchTaskRunDetail } = useTaskStore()
  const phone = useTaskTouchLayout()
  const outputId = useId()
  const [runs, setRuns] = useState<TaskRun[]>([])
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [nextPage, setNextPage] = useState<{ cursor?: string; error?: boolean }>({})
  const [pending, setPending] = useState<'head' | 'more' | null>(null)
  const pageErrorId = useId()
  const head = useRef<RunsPageInfo>({})
  const list = useRef<HTMLDivElement>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [detailState, setDetailState] = useState<{
    runId: string
    status: 'loading' | 'error'
  } | null>(null)
  const listRequest = useRef<{ controller: AbortController; newerDetails: Set<string> } | null>(null)
  const detailGeneration = useRef(0)
  const selectedRunId = useRef<string | null>(null)
  const mounted = useRef(true)
  const detailAbortController = useRef<AbortController | null>(null)

  const cancelDetailRequest = useCallback(() => {
    detailAbortController.current?.abort()
    detailAbortController.current = null
  }, [])

  const refresh = useCallback(async (cursor?: string) => {
    if (listRequest.current) return
    const controller = new AbortController()
    const newerDetails = new Set<string>()
    listRequest.current = { controller, newerDetails }
    try {
      // Let a synchronous cleanup (including StrictMode's first mount) cancel before the GET.
      await Promise.resolve()
      if (controller.signal.aborted) return
      setPending(cursor ? 'more' : 'head')
      let page: RunsPageInfo = {}
      // The v1 summary index has no review ranges. Page the canonical records
      // for review tasks so an empty range never appears as reviewed.
      const rows = await fetchTaskRuns(taskId, {
        limit: review ? 20 : 100, summaryOnly: !review, cursor, signal: controller.signal,
      }, info => { page = info })
      if (controller.signal.aborted) return
      // A reset already contains the replacement head. Only an unchanged
      // head poll can retain the loaded tail and its continuation cursor.
      const append = !!cursor && !page.reset
      const sameHead = !cursor && !page.reset && !!page.nextCursor &&
        page.nextCursor === head.current.nextCursor &&
        (page.revisionToken ?? page.revision) === (head.current.revisionToken ?? head.current.revision)
      if (!sameHead) setNextPage({ cursor: page.nextCursor })
      if (!append) {
        head.current = page
        setListStatus('ready')
      }
      setRuns((current) => {
        const previousById = new Map(current.map(run => [run.id, run]))
        const result = append || sameHead ? new Map(previousById) : new Map<string, TaskRun>()
        for (const run of rows) {
          if (append && result.has(run.id)) continue
          const previous = page.reset ? undefined : previousById.get(run.id)
          result.set(run.id, previous && newerDetails.has(run.id) ? previous : withRunDetail(run, previous))
        }
        return [...result.values()]
      })
      if (page.reset && list.current) list.current.scrollTop = 0
      if (!append && selectedRunId.current) {
        const selected = rows.find(run => run.id === selectedRunId.current)
        const removed = page.reset || (!sameHead && !selected)
        if (removed) {
          selectedRunId.current = null
          setExpandedId(null)
        }
        if (removed || (selected && !newerDetails.has(selected.id) && (selected.output || selected.error))) {
          cancelDetailRequest()
          detailGeneration.current += 1
          setDetailState(null)
        }
      }
    } catch {
      if (controller.signal.aborted) return
      if (cursor) setNextPage({ cursor, error: true })
      else setListStatus('error')
    } finally {
      if (listRequest.current?.controller === controller) {
        listRequest.current = null
        setPending(null)
      }
    }
  }, [cancelDetailRequest, fetchTaskRuns, taskId, review])

  const loadDetail = async (run: TaskRun) => {
    cancelDetailRequest()
    // An older poll may finish after this request, including with an inline legacy body.
    listRequest.current?.newerDetails.add(run.id)
    const controller = new AbortController()
    detailAbortController.current = controller
    const requestedDetailGeneration = detailGeneration.current + 1
    detailGeneration.current = requestedDetailGeneration
    selectedRunId.current = run.id
    setDetailState({ runId: run.id, status: 'loading' })
    try {
      const detail = await fetchTaskRunDetail(run.id, { signal: controller.signal })
      if (
        controller.signal.aborted ||
        !mounted.current ||
        detailGeneration.current !== requestedDetailGeneration ||
        selectedRunId.current !== run.id
      ) return
      if (detail?.id !== run.id || detail.taskId !== taskId) {
        setDetailState({ runId: run.id, status: 'error' })
        return
      }
      setRuns((current) => current.map((item) => {
        if (item.id !== run.id || item.taskId !== taskId) return item
        if (item !== run) return withRunDetail(item, detail)
        return { ...item, ...detail, sessionId: item.sessionId?.trim() ? item.sessionId : detail.sessionId }
      }))
      setDetailState(null)
    } catch {
      if (
        !controller.signal.aborted &&
        mounted.current &&
        detailGeneration.current === requestedDetailGeneration &&
        selectedRunId.current === run.id
      ) {
        setDetailState({ runId: run.id, status: 'error' })
      }
    } finally {
      if (detailAbortController.current === controller) {
        detailAbortController.current = null
      }
    }
  }

  const toggleOutput = (run: TaskRun) => {
    if (expandedId === run.id) {
      cancelDetailRequest()
      selectedRunId.current = null
      detailGeneration.current += 1
      setDetailState(null)
      setExpandedId(null)
      return
    }
    cancelDetailRequest()
    selectedRunId.current = run.id
    setDetailState(null)
    setExpandedId(run.id)
    if (!run.output && !run.error) {
      void loadDetail(run)
    }
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      cancelDetailRequest()
      selectedRunId.current = null
      detailGeneration.current += 1
    }
  }, [cancelDetailRequest])

  // Only an explicit refresh can supersede an active read. Poll ticks wait.
  useEffect(() => {
    void refresh()
    return () => {
      listRequest.current?.controller.abort()
      listRequest.current = null
    }
  }, [refresh, refreshKey])

  // Auto-poll while any run is "running" or shortly after a manual trigger.
  // Uses faster 1s polling for the first 10s after refreshKey changes, then 3s.
  const hasRunning = runs.some((r) => r.status === 'running')
  const latestId = runs[0]?.id
  const latestOutcome = runs[0]?.review?.outcome
  // A manual launch is acknowledged before the host confirms the review.
  // Reconcile its cursor or block once when the terminal row reaches the panel.
  useEffect(() => {
    if (!review || !latestId || !latestOutcome || latestOutcome === 'running') return
    const state = useTaskStore.getState()
    const task = state.tasks.find(item => item.id === taskId)
    if (!task?.review || isOneTimeTask(task)) return
    const blocked = latestOutcome === 'diverged' || latestOutcome === 'uncertain'
    if (task.reviewState?.pending?.runId === latestId || (blocked && task.reviewState?.blocked?.runId !== latestId)) {
      void state.fetchTasks()
    }
  }, [latestId, latestOutcome, review, taskId])

  useEffect(() => {
    if (!hasRunning && refreshKey === 0) return // no reason to poll initially
    // Start with fast polling (1s) to give snappy feedback after "Run Now"
    let interval = 1000
    let timer = setInterval(refresh, interval)
    // After 10s, switch to slower 3s polling if still running
    const slowDown = setTimeout(() => {
      clearInterval(timer)
      if (hasRunning) {
        timer = setInterval(refresh, 3000)
      }
    }, 10000)
    // If nothing is running and initial window passes, stop entirely
    const stopTimer = hasRunning ? undefined : setTimeout(() => clearInterval(timer), 12000)
    return () => {
      clearInterval(timer)
      clearTimeout(slowDown)
      if (stopTimer) clearTimeout(stopTimer)
    }
  }, [hasRunning, taskId, refreshKey, refresh])

  return (
    // A drawer under its row, not a card inside it: the border-top continues
    // the list's own separator and the fill is the next surface layer down.
    <section id={id} aria-label={t('tasks.logsTitle')} className="min-w-0 border-t border-[var(--color-border)] bg-[var(--color-surface-sidebar)]">
      {/* Header */}
      <div className="flex items-center justify-between px-4 pb-1 pt-2.5">
        <span className="text-[13px] font-semibold text-[var(--color-text-secondary)]">{t('tasks.logsTitle')}</span>
        <IconButton
          icon={<X size={14} strokeWidth={1.75} aria-hidden="true" />}
          label={t('tasks.close')}
          size={phone ? '2xl' : 'xs'}
          tone="muted"
          onClick={onClose}
        />
      </div>

      {/* Content */}
      <div ref={list} className="max-h-[min(16rem,60dvh)] overflow-y-auto px-4 pb-3">
        {listStatus === 'error' && (
          <ErrorState
            size="sm"
            className={phone ? '[&>button]:min-h-11' : '@max-xl:[&>button]:min-h-11'}
            title={runs.length ? t('tasks.logsRefreshFailed') : t('tasks.logsLoadFailed')}
            onRetry={() => {
              if (listRequest.current) return
              setListStatus('loading')
              void refresh()
            }}
            retryLabel={t('common.retry')}
          />
        )}
        {runs.length === 0 && listStatus === 'loading' ? (
          // Same 16px brand spinner in the same `py-6` box; the label goes from
          // an `aria-label` on the SVG to an `aria-live` region, so the wait is
          // announced rather than only readable on focus.
          <LoadingState size="sm" label={t('common.loading')} labelHidden />
        ) : runs.length === 0 ? (
          listStatus === 'ready' && <EmptyState variant="plain" size="sm" description={t('tasks.noLogs')} />
        ) : (
          <div className="divide-y divide-[var(--color-border)]">
            {runs.map((run) => {
              const isExpanded = expandedId === run.id
              const range = run.review?.range
              const legacySummary = !run.review && !run.sessionId?.trim() && run.hasOutput === undefined && run.hasError === undefined
              return (
                <div key={run.id} className="py-2">
                  <div className="flex min-h-7 flex-wrap items-center gap-x-2.5 gap-y-1">
                    <TaskRunStatusBadge status={run.status} review={run.review} />
                    {range && range.count > 0 && (
                      <span className="min-w-0 text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
                        {t('tasks.reviewRange', {
                          branch: range.branch, count: range.count,
                          range: (range.base ? range.base.slice(0, 12) + '..' : '') + range.head.slice(0, 12),
                        })}
                      </span>
                    )}

                    {/* Time — mono, so timestamps line up down the column */}
                    <time dateTime={run.startedAt} className="font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                      {new Date(run.startedAt).toLocaleString()}
                    </time>

                    {/* Duration */}
                    {run.durationMs != null && (
                      <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
                        {t('tasks.duration', { s: Math.round(run.durationMs / 1000) })}
                      </span>
                    )}

                    <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1 @max-xl:[&>button]:min-h-11">
                      <TaskRunSessionButton run={run} />

                      {(isExpanded || legacySummary || run.output || run.error || run.hasOutput || run.hasError) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className={phone ? 'min-h-11 min-w-11' : undefined}
                          aria-expanded={isExpanded}
                          aria-controls={isExpanded ? outputId : undefined}
                          onClick={() => { void toggleOutput(run) }}
                        >
                          {isExpanded ? t('tasks.hideOutput') : t('tasks.viewOutput')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Expanded output */}
                  {isExpanded && (
                    <div id={outputId}>
                      {run.output || run.error || detailState?.runId !== run.id ? (
                        <RunOutput run={run} />
                      ) : detailState.status === 'loading' ? (
                        <Card radius="lg" surface="lowest" padding="none" className="mt-2.5 px-4 py-3">
                          <LoadingState variant="inline" size="sm" label={t('common.loading')} />
                        </Card>
                      ) : (
                        <ErrorState
                          size="sm"
                          className={phone ? 'mt-2.5 [&>button]:min-h-11' : 'mt-2.5'}
                          title={t('common.error')}
                          onRetry={() => { void loadDetail(run) }}
                          retryLabel={t('common.retry')}
                        />
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {nextPage.cursor && (
          <div className="flex items-center gap-2">
            {nextPage.error && (
              <div id={pageErrorId} className="min-w-0 flex-1">
                <ErrorState size="sm" title={t('tasks.logsMoreFailed')} />
              </div>
            )}
            <Button
              block={!nextPage.error}
              variant={nextPage.error ? 'danger-outline' : 'ghost'}
              size="sm"
              className={phone ? 'min-h-11' : '@max-xl:min-h-11'}
              aria-describedby={nextPage.error ? pageErrorId : undefined}
              disabled={pending === 'head'}
              loading={pending === 'more'}
              onClick={() => { void refresh(nextPage.cursor) }}
            >
              {nextPage.error ? t('common.retry') : t('trace.list.loadMore')}
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}
