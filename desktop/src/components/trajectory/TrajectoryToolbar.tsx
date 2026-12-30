import { useId, type ReactNode } from 'react'
import { ChevronRight, Clock, ListCollapse, Wrench } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { SearchField } from '@/components/ui/SearchField'
import { cx } from '@/lib/cx'
import { formatTokenCount } from '../../lib/trace/formatters'
import type { TrajectoryTotals } from '../../lib/trajectory/viewModel'

type Props = {
  summaryOnly?: boolean
  durationMode: boolean
  onDurationModeChange: (value: boolean) => void
  turnsCollapsed: boolean
  onTurnsCollapsedChange: (value: boolean) => void
  toolsHidden: boolean
  onToolsHiddenChange: (value: boolean) => void
  query: string
  onQueryChange: (value: string) => void
  /** Matching rows while a search is active. */
  matchCount: number | null
  totals: TrajectoryTotals
  /** Older history is not loaded yet, so the totals cover only part of the session. */
  totalsPartial: boolean
  /** Subagent breadcrumb: shown when viewing a subagent's trajectory. */
  agentLabel: string | null
  onExitAgent: () => void
  /** Session controls after the search field: Stop, while 轨迹 hides the composer. */
  actions?: ReactNode
}

/** A labeled on/off toggle; icon-only toggles were too hard to discover. */
function ToggleButton({ pressed, onClick, icon, children, title }: { pressed: boolean; onClick: () => void; icon: ReactNode; children: ReactNode; title?: string }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-pressed={pressed}
      onClick={onClick}
      icon={icon}
      title={title}
      className="shrink-0 whitespace-nowrap aria-pressed:bg-[var(--color-surface-selected)] aria-pressed:text-[var(--color-text-primary)]"
    >
      {children}
    </Button>
  )
}

export function TrajectoryToolbar({
  summaryOnly = false,
  durationMode,
  onDurationModeChange,
  turnsCollapsed,
  onTurnsCollapsedChange,
  toolsHidden,
  onToolsHiddenChange,
  query,
  onQueryChange,
  matchCount,
  totals,
  totalsPartial,
  agentLabel,
  onExitAgent,
  actions,
}: Props) {
  const t = useTranslation()
  const totalsId = useId()
  const cacheBase = totals.input + totals.cacheRead + totals.cacheWrite
  const cacheHit = cacheBase > 0 ? (totals.cacheRead / cacheBase) * 100 : null
  const summary = [
    totalsPartial && totals.firstTurn !== null ? t('trajectory.toolbar.loadedFrom', { turn: totals.firstTurn }) : null,
    t('trajectory.toolbar.totals', {
      turns: totals.turns,
      steps: totals.steps,
      tools: totals.tools,
      tokens: formatTokenCount(cacheBase + totals.output),
    }),
    totals.errors > 0 ? t('trajectory.table.errorCount', { count: totals.errors }) : null,
    cacheHit !== null ? t('trajectory.toolbar.cacheHit', { percent: cacheHit.toFixed(cacheHit >= 99.95 ? 0 : 1) }) : null,
  ].filter(Boolean).join(' · ')
  return (
    <div className="@container flex min-h-10 min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-[var(--color-border)] px-2 py-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {!summaryOnly && <ToggleButton
          pressed={durationMode}
          onClick={() => onDurationModeChange(!durationMode)}
          icon={<Clock size={14} strokeWidth={1.75} aria-hidden />}
          title={t('trajectory.toolbar.durationHint')}
        >
          {t('trajectory.toolbar.duration')}
        </ToggleButton>}
        <ToggleButton pressed={turnsCollapsed} onClick={() => onTurnsCollapsedChange(!turnsCollapsed)} icon={<ListCollapse size={14} strokeWidth={1.75} aria-hidden />}>
          {t('trajectory.toolbar.collapseTurns')}
        </ToggleButton>
        <ToggleButton pressed={toolsHidden} onClick={() => onToolsHiddenChange(!toolsHidden)} icon={<Wrench size={14} strokeWidth={1.75} aria-hidden />}>
          {t('trajectory.toolbar.hideTools')}
        </ToggleButton>
      </div>
      {agentLabel && (
        <nav aria-label={t('trajectory.subagent.breadcrumb')} className="flex min-w-0 flex-[1_1_9rem] items-center gap-1 text-[12px]">
          <Button size="sm" variant="ghost" onClick={onExitAgent} className="shrink-0 whitespace-nowrap">
            {t('trajectory.subagent.main')}
          </Button>
          <ChevronRight size={12} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--color-text-tertiary)]" />
          <span className="truncate font-medium text-[var(--color-text-primary)]" title={agentLabel}>{agentLabel}</span>
        </nav>
      )}
      <div className={summaryOnly ? 'w-full pb-1' : 'flex min-w-0 flex-[2_1_16rem] items-center justify-end gap-2'}>
        <span
          id={totalsId}
          className={cx(
            'min-w-0 text-[12px] tabular-nums text-[var(--color-text-tertiary)]',
            summaryOnly ? 'block' : 'truncate',
            !summaryOnly && (matchCount === null ? 'hidden @min-[760px]:block' : 'shrink-0'),
          )}
          data-testid="trajectory-totals"
          title={matchCount === null ? t('trajectory.toolbar.totalsHint') : undefined}
        >
          {matchCount !== null ? t('trajectory.toolbar.matches', { count: matchCount }) : summary}
        </span>
        {!summaryOnly && <SearchField
          value={query}
          onChange={onQueryChange}
          label={t('trajectory.toolbar.search')}
          aria-describedby={matchCount !== null ? totalsId : undefined}
          placeholder={t('trajectory.toolbar.search')}
          clearable
          clearLabel={t('trajectory.toolbar.clearSearch')}
          size="sm"
          containerClassName="flex-[1_1_10rem] @min-[560px]:max-w-44 @min-[760px]:shrink-0"
        />}
        {actions}
      </div>
    </div>
  )
}
