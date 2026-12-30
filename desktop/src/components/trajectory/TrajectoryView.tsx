import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { subscribeConnection } from '../../api/connectionLifetime'
import { trajectoryConnectionId } from '../../lib/trajectory/sharedRead'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { LoadingState } from '@/components/ui/LoadingState'
import { topDialog } from '@/components/ui/Modal'
import { cx } from '@/lib/cx'
import { isImeComposing } from '@/lib/ime'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import type { PhoneWorkspace } from '../../lib/phoneWorkspace'
import { formatDurationMs } from '../../lib/trace/formatters'
import { buildMinimap } from '../../lib/trajectory/minimap'
import {
  buildTrajectoryItems,
  computeTotals,
  computeTurnStats,
  listTurns,
  matchesQuery,
  orderTrajectoryRows,
  queryTerms,
  rowSearchText,
} from '../../lib/trajectory/viewModel'
import type { TrajectoryRow } from '../../types/trajectory'
import { TrajectoryDetailPanel } from './TrajectoryDetailPanel'
import { readTrajectoryToolLink } from './TrajectoryLinkContext'
import { TrajectoryMinimap } from './TrajectoryMinimap'
import { TrajectoryTable, type TableRange, type TableScrollRequest } from './TrajectoryTable'
import { TrajectoryStopButton } from './TrajectoryStopButton'
import { TrajectoryToolbar } from './TrajectoryToolbar'
import { turnLabel } from './trajectoryLabels'
import { trajectoryScopeKey, useTrajectoryData } from './useTrajectoryData'
import { readToolIssuer } from './useTrajectoryDetail'

/** Search text is derived once per row object; merged rows are new objects. */
const searchTextCache = new WeakMap<TrajectoryRow, string>()
function cachedSearchText(row: TrajectoryRow): string {
  let text = searchTextCache.get(row)
  if (text === undefined) {
    text = rowSearchText(row)
    searchTextCache.set(row, text)
  }
  return text
}

/** How many older pages a jump may pull in while looking for its row. */
const NAV_PAGE_BUDGET = 40
const SEARCH_DEBOUNCE_MS = 150
/** The ledger stays readable down to this width; below it the detail becomes a drawer. */
const LEDGER_MIN_WIDTH = 360
const DRAWER_BELOW = 760

type AgentFrame = { agentId: string; label: string; parentSelectedId: string | null }

type Props = {
  sessionId: string
  /** Android hosts expose the session ledger, without row or trace reads. */
  phone?: PhoneWorkspace
  /** False while the chat tab is showing; nothing is fetched or polled then. */
  visible: boolean
  running: boolean
  activityKey: string | number
}

export default function TrajectoryView(props: Props) {
  const connection = useSyncExternalStore(listener => subscribeConnection(listener), trajectoryConnectionId)
  return <SessionTrajectory key={trajectoryScopeKey(connection, props.sessionId, props.phone)} {...props} />
}

function TrajectoryLoadError({ error, older, onRetry, loading }: {
  error: string
  older?: boolean
  onRetry: () => void
  loading?: boolean
}) {
  const translate = useTranslation()
  const errorId = useId()
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-error-container)] px-3 py-1 text-[13px] text-[var(--color-on-error-container)]">
      <span id={errorId} role="alert" className="max-h-20 min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">
        {older && <>{translate('trajectory.table.loadOlder')} · </>}
        {error ? translate('trajectory.detail.loadFailed', { error }) : translate('trajectory.loadFailed')}
      </span>
      <Button size="sm" variant="secondary" className="shrink-0" aria-describedby={errorId} loading={loading} onClick={onRetry}>
        {translate('common.retry')}
      </Button>
    </div>
  )
}

function SessionTrajectory({ sessionId, phone, visible, running, activityKey }: Props) {
  const t = useTranslation()
  const [agentStack, setAgentStack] = useState<AgentFrame[]>([])
  const agent = agentStack[agentStack.length - 1]
  const agentId = agent?.agentId
  const { state, loadOlder, retry } = useTrajectoryData({
    sessionId,
    phone,
    agentId,
    visible,
    running,
    activityKey,
  })

  const [selection, setSelection] = useState<TrajectoryRow | null>(null)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [durationMode, setDurationMode] = useState(false)
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<number>>(() => new Set())
  const [toolsHidden, setToolsHidden] = useState(false)
  const [scrollRequest, setScrollRequest] = useState<TableScrollRequest | null>(null)
  const [pendingReveal, setPendingReveal] = useState<{ rowId: string; align: TableScrollRequest['align']; offset?: number } | null>(null)
  const [range, setRange] = useState<TableRange | null>(null)
  const [splitWidth, setSplitWidth] = useState(0)
  const splitRef = useRef<HTMLDivElement>(null)
  const tableWrapRef = useRef<HTMLDivElement>(null)
  const detailWidth = useTrajectoryViewStore((s) => s.detailWidth)
  const setDetailWidth = useTrajectoryViewStore((s) => s.setDetailWidth)
  const revealInChat = useTrajectoryViewStore((s) => s.revealInChat)
  const consumeNav = useTrajectoryViewStore((s) => s.consumeNav)
  const nav = useTrajectoryViewStore((s) => (!phone && s.nav?.to === 'trajectory' && s.nav.sessionId === sessionId ? s.nav : null))

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  useLayoutEffect(() => {
    const element = splitRef.current
    if (!element) return
    setSplitWidth(element.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setSplitWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const hasOlder = Boolean(state.olderCursor)
  const drawer = !phone && visible && splitWidth > 0 && splitWidth < DRAWER_BELOW
  const olderBlocked = state.olderError !== null || state.status === 'error'
  const ordered = useMemo(
    () => orderTrajectoryRows(state.rows, state.snapshots, { hasOlder }),
    [hasOlder, state.rows, state.snapshots],
  )
  const rowsById = useMemo(() => new Map(ordered.map((row) => [row.id, row])), [ordered])
  // Loading a sibling can promote the selected t: link to a scoped row id.
  const selectedRow = useMemo(() => {
    if (!selection) return null
    const selected = rowsById.get(selection.id)
    if (selection.kind !== 'tool') return selected ?? null
    const start = selection.loc[0]?.[0]
    if (start === undefined || selected?.loc.some(loc => loc[0] === start)) return selected ?? null
    const candidates = ordered.filter(row => row.kind === 'tool' && row.toolUseId === selection.toolUseId &&
      row.loc.some(loc => loc[0] === start))
    return candidates.length === 1 ? candidates[0]! : null
  }, [ordered, rowsById, selection])
  const selectedId = selectedRow?.id ?? null
  const items = useMemo(
    () => buildTrajectoryItems(ordered, { collapsedTurns, hideTools: toolsHidden, query: debouncedQuery }, cachedSearchText),
    [collapsedTurns, debouncedQuery, ordered, toolsHidden],
  )
  const itemIndexById = useMemo(() => {
    const map = new Map<string, number>()
    items.forEach((item, index) => { if (item.type === 'row') map.set(item.row.id, index) })
    return map
  }, [items])
  const totals = useMemo(() => computeTotals(ordered), [ordered])
  const turnStats = useMemo(() => computeTurnStats(ordered), [ordered])
  const terms = useMemo(() => queryTerms(debouncedQuery), [debouncedQuery])
  const minimap = useMemo(
    () => phone ? null : buildMinimap(ordered, durationMode ? 'duration' : 'sequence', {
      selectedId,
      isMatch: terms.length ? (row) => matchesQuery(cachedSearchText(row), terms) : undefined,
    }),
    [durationMode, ordered, phone, selectedId, terms],
  )

  const requestScroll = useCallback((index: number, align: TableScrollRequest['align'], offset?: number) => {
    setScrollRequest((previous) => ({ index, align, offset, nonce: (previous?.nonce ?? 0) + 1 }))
  }, [])

  const selectRow = useCallback((rowId: string) => {
    if (nav) consumeNav(nav.nonce)
    setSelection(rowsById.get(rowId) ?? null)
  }, [consumeNav, nav, rowsById])

  // Make a row visible even when folding or the tool filter hides it, then scroll to it.
  const reveal = useCallback((rowId: string, align: TableScrollRequest['align'] = 'center') => {
    const row = rowsById.get(rowId)
    if (!row) return false
    selectRow(rowId)
    if (row.turn !== null && collapsedTurns.has(row.turn)) {
      setCollapsedTurns((previous) => {
        const next = new Set(previous)
        next.delete(row.turn!)
        return next
      })
    }
    if (row.kind === 'tool' && toolsHidden) setToolsHidden(false)
    if (terms.length && !matchesQuery(cachedSearchText(row), terms)) {
      setQuery('')
      setDebouncedQuery('')
    }
    setPendingReveal({ rowId, align })
    return true
  }, [collapsedTurns, rowsById, selectRow, terms, toolsHidden])

  // Finish a reveal once the row has an index in the rendered list.
  useEffect(() => {
    if (!pendingReveal) return
    const index = itemIndexById.get(pendingReveal.rowId)
    if (index === undefined) return
    setPendingReveal(null)
    requestScroll(index, pendingReveal.align, pendingReveal.offset)
  }, [itemIndexById, pendingReveal, requestScroll])

  // View options reshape the list. Keep the reader where they were: the
  // selected row if there is one, otherwise the row at the top of the view.
  const viewKey = `${debouncedQuery}\0${toolsHidden}\0${[...collapsedTurns].join(',')}`
  const lastViewKey = useRef(viewKey)
  const previousItems = useRef(items)
  useEffect(() => {
    if (lastViewKey.current === viewKey) {
      previousItems.current = items
      return
    }
    lastViewKey.current = viewKey
    const before = previousItems.current
    previousItems.current = items
    if (selectedId && itemIndexById.has(selectedId)) {
      setPendingReveal({ rowId: selectedId, align: 'center' })
      return
    }
    const anchor = range ? before[range.first] : undefined
    if (anchor?.type === 'row' && itemIndexById.has(anchor.row.id)) {
      setPendingReveal({ rowId: anchor.row.id, align: 'offset', offset: range!.firstOffset })
    } else if (items.length) {
      requestScroll(0, 'offset', 0)
    }
  }, [itemIndexById, items, range, requestScroll, selectedId, viewKey])

  // Follow the tail only when data grows (new records), never on a view change.
  const atBottom = useRef(true)
  useEffect(() => {
    if (range) atBottom.current = range.atBottom
  }, [range])
  const lastRowCount = useRef(0)
  useEffect(() => {
    const grew = ordered.length > lastRowCount.current
    const first = lastRowCount.current === 0
    lastRowCount.current = ordered.length
    if (!grew || pendingReveal) return
    if ((first || atBottom.current) && items.length) requestScroll(items.length - 1, 'end')
    // `items` is read for its length at the moment rows grow.
  }, [ordered.length, pendingReveal, requestScroll, items.length])

  const focusTable = useCallback(() => {
    tableWrapRef.current?.querySelector<HTMLElement>('[role=listbox]')?.focus({ preventScroll: true })
  }, [])

  // Jump requests from the chat ("view in trajectory").
  const navAttempts = useRef({ nonce: 0, count: 0 })
  const link = useMemo(() => nav?.to === 'trajectory' ? readTrajectoryToolLink(nav.rowId) : null, [nav])
  const pendingLink = useRef<number | null>(null)
  useEffect(() => {
    if (!visible || !link || !nav) return
    pendingLink.current = nav.nonce
    return () => {
      pendingLink.current = null
      // A StrictMode effect replay immediately takes the same request back.
      queueMicrotask(() => {
        if (pendingLink.current !== nav.nonce) consumeNav(nav.nonce)
      })
    }
  }, [consumeNav, link, nav, visible])

  useEffect(() => {
    if (!visible || !nav || nav.to !== 'trajectory') return
    if (agentStack.length) {
      setAgentStack([])
      setSelection(null)
      return
    }
    if (link && link.connection !== String(trajectoryConnectionId())) {
      consumeNav(nav.nonce)
      return
    }
    if (state.version === 0) return
    if (navAttempts.current.nonce !== nav.nonce) {
      navAttempts.current = { nonce: nav.nonce, count: 0 }
      if (drawer || link) setSelection(null)
    }
    const jump = (rowId?: string) => {
      if (rowId && reveal(rowId)) {
        if (!drawer) focusTable()
        return
      }
      if (state.loadingOlder || olderBlocked) return
      if (state.olderCursor && navAttempts.current.count < NAV_PAGE_BUDGET) {
        navAttempts.current.count++
        void loadOlder()
        return
      }
      consumeNav(nav.nonce)
    }
    if (!link) {
      const target = rowsById.get(nav.rowId)
      if (target?.kind === 'tool' && nav.rowId === `t:${target.toolUseId}` && ordered.some(row =>
        row.kind === 'tool' && row !== target && row.toolUseId === target.toolUseId)) {
        consumeNav(nav.nonce)
        return
      }
      return jump(nav.rowId)
    }
    if (state.loadingOlder) return
    const controller = new AbortController()
    const resolve = async () => {
      let match: string | undefined
      for (const row of ordered) {
        if (row.kind !== 'tool' || row.toolUseId !== link.toolUseId || !row.loc.length) continue
        if (row.toolName === undefined && !row.parentId) continue
        const uuid = await readToolIssuer(sessionId, row, controller.signal)
        if (controller.signal.aborted || link.connection !== String(trajectoryConnectionId())) return
        if (!uuid || uuid !== link.issuerUuid) continue
        if (match) return consumeNav(nav.nonce)
        match = row.id
      }
      if (useTrajectoryViewStore.getState().nav === nav) jump(match)
    }
    void resolve().catch(() => {
      if (!controller.signal.aborted) consumeNav(nav.nonce)
    })
    return () => controller.abort()
  }, [agentStack.length, consumeNav, drawer, focusTable, link, loadOlder, nav, olderBlocked, ordered, reveal, rowsById, sessionId, state.loadingOlder, state.olderCursor, state.version, visible])

  // Coming back from a subagent: reselect the row that opened it once the main rows are in.
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)
  useEffect(() => {
    if (!pendingRestore || agentId) return
    if (reveal(pendingRestore)) setPendingRestore(null)
  }, [agentId, pendingRestore, reveal])

  const handleLoadOlder = useCallback(async () => {
    // Anchor on the first transcript row in view, at its current distance from the top.
    const anchorItem = range ? items[range.first] : items[0]
    const anchor = anchorItem?.type === 'row' ? anchorItem.row.id : null
    const offset = range?.firstOffset ?? 0
    const loaded = await loadOlder()
    if (loaded && anchor) setPendingReveal({ rowId: anchor, align: 'offset', offset })
  }, [items, loadOlder, range])

  const handleToggleTurn = useCallback((turn: number) => {
    setCollapsedTurns((previous) => {
      const next = new Set(previous)
      if (next.has(turn)) next.delete(turn)
      else next.add(turn)
      return next
    })
  }, [])

  const handleLocateInChat = useCallback((row: TrajectoryRow, uuids: string[]) => {
    revealInChat(sessionId, { toolUseId: row.toolUseId, uuids })
  }, [revealInChat, sessionId])

  const viewport = useMemo(() => {
    if (!minimap || !range || !items.length) return null
    const slice = items.slice(range.first, range.last + 1)
    const first = slice.find((item) => item.type === 'row')
    const last = [...slice].reverse().find((item) => item.type === 'row')
    if (first?.type !== 'row' || last?.type !== 'row') return null
    const a = minimap.positions.get(first.row.id)
    const b = minimap.positions.get(last.row.id)
    if (!a || !b) return null
    return { x: a.x, w: Math.max(0, b.x + b.w - a.x) }
  }, [items, minimap, range])

  const currentTurn = useMemo(() => {
    if (!range) return null
    for (let index = range.first; index < items.length; index++) {
      const item = items[index]!
      const turn = item.type === 'row' ? item.row.turn : item.turn
      if (turn !== null && turn !== undefined) return turn
    }
    return null
  }, [items, range])

  const drawerOpen = drawer && selectedRow !== null
  const wasDrawerOpen = useRef(false)
  useLayoutEffect(() => {
    if (wasDrawerOpen.current && !drawerOpen && visible && !selectedRow) focusTable()
    wasDrawerOpen.current = drawerOpen
  }, [drawerOpen, focusTable, selectedRow, visible])
  const maxDetailWidth = Math.max(320, splitWidth - LEDGER_MIN_WIDTH)
  const closeDetail = useCallback(() => setSelection(null), [])
  const missingSnapshots = !phone && ordered.some(row => row.kind === 'assistant') && !ordered.some(row => row.snapshot)
  const earlierSnapshots = missingSnapshots && hasOlder && state.snapshots.length > 0
  const showPageError = (state.status === 'error' && state.version === 0) || (!!phone && state.error !== null)

  let body: React.ReactNode
  if (state.status === 'loading' && state.version === 0) {
    body = <LoadingState label={t('trajectory.loading')} variant="inline" size="md" className="flex-1" />
  } else if (showPageError) {
    body = (
      <div className="flex flex-1 items-center justify-center p-8">
        <ErrorState title={t('trajectory.loadFailed')} detail={phone ? undefined : state.error ?? undefined} onRetry={() => void retry()} retryLabel={t('common.retry')} />
      </div>
    )
  } else if (!ordered.length) {
    body = (
      <EmptyState
        title={t('trajectory.empty.title')}
        description={phone ? undefined : t('trajectory.empty.description')}
        action={phone && hasOlder && !olderBlocked ? {
          label: t(state.loadingOlder ? 'common.loading' : 'trajectory.table.loadOlder'),
          onClick: () => void loadOlder(),
        } : undefined}
        className="flex-1"
      />
    )
  } else if (!items.length && terms.length) {
    body = (
      <EmptyState
        title={t('trajectory.search.noResults')}
        description={t(hasOlder ? 'trajectory.search.noResultsPartial' : 'trajectory.search.noResultsHint')}
        action={hasOlder && !olderBlocked ? { label: t('trajectory.table.loadOlder'), onClick: () => void loadOlder() } : undefined}
        className="flex-1"
      />
    )
  } else {
    body = (
      <TrajectoryTable
        summaryOnly={!!phone}
        items={items}
        selectedId={selectedId}
        collapsedTurns={collapsedTurns}
        terms={terms}
        running={running && !agentId}
        onSelect={selectRow}
        onToggleTurn={handleToggleTurn}
        onEscape={closeDetail}
        scrollRequest={scrollRequest}
        onRangeChange={setRange}
        header={hasOlder && (!earlierSnapshots || terms.length > 0) ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={state.loadingOlder || olderBlocked}
            onClick={() => void handleLoadOlder()}
          >
            {state.loadingOlder ? t('common.loading') : t(terms.length ? 'trajectory.table.searchLoaded' : 'trajectory.table.loadOlder')}
          </Button>
        ) : null}
      />
    )
  }

  const showControls = !phone || (ordered.length > 0 && !showPageError)
  const currentStats = currentTurn !== null ? turnStats.get(currentTurn) : undefined

  return (
    <div
      className={cx('flex min-h-0 min-w-0 flex-1 flex-col', phone && '[&_button]:min-h-11 [&_button]:min-w-11')}
      data-testid="trajectory-view"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && selectedId && !drawerOpen && !topDialog() && !isImeComposing(event.nativeEvent)) {
          event.stopPropagation()
          if (!event.defaultPrevented) closeDetail()
        }
      }}
    >
      {showControls && <TrajectoryToolbar
        summaryOnly={!!phone}
        durationMode={durationMode}
        onDurationModeChange={setDurationMode}
        turnsCollapsed={collapsedTurns.size > 0}
        onTurnsCollapsedChange={(collapse) => setCollapsedTurns(collapse ? new Set(listTurns(ordered)) : new Set())}
        toolsHidden={toolsHidden}
        onToolsHiddenChange={setToolsHidden}
        query={query}
        onQueryChange={setQuery}
        matchCount={terms.length ? items.filter((item) => item.type === 'row').length : null}
        totals={totals}
        totalsPartial={hasOlder}
        agentLabel={agent?.label ?? null}
        onExitAgent={() => {
          const parentSelection = agentStack[0]?.parentSelectedId ?? null
          setAgentStack([])
          setSelection(null)
          if (parentSelection) setPendingRestore(parentSelection)
        }}
        actions={phone ? null : <TrajectoryStopButton sessionId={sessionId} />}
      />}
      {minimap && ordered.length > 0 && <TrajectoryMinimap model={minimap} viewport={viewport} rowsById={rowsById} onSelect={reveal} />}
      {missingSnapshots && !terms.length && (
        <div data-testid="trajectory-no-snapshots" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--color-border)] px-3 py-1 text-[12px] text-[var(--color-text-secondary)]">
          <span>{t(agentId ? 'trajectory.subagent.breadcrumb' : 'trajectory.subagent.main')} · {t('trajectory.tab.prompt')}</span>
          {earlierSnapshots ? (
            <Button
              variant="link"
              size="sm"
              disabled={state.loadingOlder || olderBlocked}
              onClick={() => void handleLoadOlder()}
            >
              {t(state.loadingOlder ? 'common.loading' : 'trajectory.table.loadOlder')}
            </Button>
          ) : <span>{t('trajectory.detail.notLoaded')}</span>}
        </div>
      )}
      {!showPageError && state.error !== null && (
        <TrajectoryLoadError error={state.error} onRetry={() => void retry()} />
      )}
      {!showPageError && state.olderError !== null && state.status !== 'error' && (
        <TrajectoryLoadError
          error={phone ? '' : state.olderError}
          older
          loading={state.loadingOlder}
          onRetry={() => void (nav ? loadOlder() : handleLoadOlder())}
        />
      )}
      {showControls && currentTurn !== null && currentStats && !terms.length && (
        <div className={`flex ${phone ? 'flex-wrap gap-y-1' : 'h-7'} shrink-0 items-center gap-x-2 border-b border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-3 text-[12px] tabular-nums text-[var(--color-text-tertiary)]`} data-testid="trajectory-turn-bar">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleToggleTurn(currentTurn)}
            aria-expanded={!collapsedTurns.has(currentTurn)}
          >
            {collapsedTurns.has(currentTurn) ? <ChevronRight size={12} strokeWidth={1.75} aria-hidden /> : <ChevronDown size={12} strokeWidth={1.75} aria-hidden />}
            {turnLabel(currentTurn, t)}
          </Button>
          <span>{t('trajectory.table.toolCount', { count: currentStats.tools })}</span>
          {currentStats.errors > 0 && <span className="text-[var(--color-error)]">{t('trajectory.table.errorCount', { count: currentStats.errors })}</span>}
          {currentStats.durationMs > 0 && <span>{t('trajectory.detail.approx', { value: formatDurationMs(currentStats.durationMs) })}</span>}
        </div>
      )}
      <div ref={splitRef} className="relative flex min-h-0 flex-1">
        <div
          ref={tableWrapRef}
          aria-hidden={drawerOpen || undefined}
          {...(drawerOpen ? { inert: '' } : {})}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {body}
        </div>
        {!phone && selectedRow && (
          <TrajectoryDetailPanel
            sessionId={sessionId}
            agentId={agentId}
            row={selectedRow}
            rows={ordered}
            width={detailWidth}
            maxWidth={maxDetailWidth}
            mode={drawer ? 'drawer' : 'side'}
            allowRawRequest
            running={running && !agentId}
            onWidthChange={setDetailWidth}
            onClose={closeDetail}
            onLocateInChat={agentId || !visible ? null : handleLocateInChat}
            onOpenAgent={(id, label) => {
              setAgentStack((previous) => [...previous, { agentId: id, label, parentSelectedId: selectedId }])
              setSelection(null)
            }}
            onSelectRow={(rowId) => { reveal(rowId) }}
          />
        )}
      </div>
    </div>
  )
}
