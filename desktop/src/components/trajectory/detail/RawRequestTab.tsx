import { useEffect, useState } from 'react'
import { useTranslation } from '../../../i18n'
import { trajectoryApi } from '../../../api/trajectory'
import { EmptyState } from '@/components/ui/EmptyState'
import { Spinner } from '@/components/ui/Spinner'
import { Switch } from '@/components/ui/Switch'
import { findTraceCallForRow, matchesTraceDetail, type TraceCallLookup } from '../../../lib/trajectory/findTraceCall'
import { trajectoryConnectionId } from '../../../lib/trajectory/sharedRead'
import { useSettingsStore } from '../../../stores/settingsStore'
import type { TrajectoryRow } from '../../../types/trajectory'
import { TraceSectionStateProvider } from '@/components/trace/detail/Section'
import { RawRequestDetail } from '@/components/trace/detail/RawRequestDetail'
import { RequestSummary } from './RequestSummary'

type LookupState = TraceCallLookup | { status: 'error'; error: string }

/**
 * Locate the exchange within the row's time window, then verify its identity
 * again when the full record arrives.
 */
export function RawRequestTab({ sessionId, agentId, row }: { sessionId: string; agentId?: string; row: TrajectoryRow }) {
  const t = useTranslation()
  const captureEnabled = useSettingsStore((state) => state.traceCapture?.enabled === true)
  const setCaptureEnabled = useSettingsStore((state) => state.setTraceCaptureEnabled)
  const connection = trajectoryConnectionId()
  const matchKey = JSON.stringify([connection, sessionId, agentId, row.id, row.requestId, row.model, row.startTs, row.ts, row.endTs])
  const [lookup, setLookup] = useState<{ key: string; state: LookupState }>()
  const state = lookup?.key === matchKey ? lookup.state : undefined

  useEffect(() => {
    const controller = new AbortController()
    setLookup(undefined)
    const update = (state: LookupState) => {
      if (!controller.signal.aborted) setLookup({ key: matchKey, state })
    }
    findTraceCallForRow(row, (from, to) => trajectoryApi.getTraceCallsNear(sessionId, from, to, { signal: controller.signal }), { agentId, sessionId }).then(
      update,
      (error: unknown) => update({ status: 'error', error: error instanceof Error ? error.message : String(error) }),
    )
    return () => controller.abort()
  }, [matchKey, sessionId, agentId])

  const captureSwitch = (
    <div className="rounded-[var(--radius-md)] border border-[var(--color-border)] px-3 py-2.5">
      <Switch
        checked={captureEnabled}
        onChange={(enabled) => void setCaptureEnabled(enabled)}
        label={t('trajectory.request.captureToggle')}
        description={t('trajectory.request.captureHint')}
        size="sm"
      />
    </div>
  )

  if (!state) return <div className="flex justify-center py-8"><Spinner size={16} /></div>
  if (state.status === 'error') {
    return <EmptyState description={t('trajectory.detail.loadFailed', { error: state.error })} variant="dashed" size="sm" />
  }
  if (state.status === 'uncaptured' || state.status === 'unmatched') {
    return (
      <div className="flex flex-col gap-3">
        <EmptyState
          description={t(state.status === 'uncaptured' ? 'trajectory.request.uncaptured' : 'trajectory.request.unmatched')}
          variant="dashed"
          size="sm"
        />
        {!captureEnabled && captureSwitch}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <TraceSectionStateProvider continuous scopeId={`trajectory:${connection}:${sessionId}:${state.call.id}`}>
        <RawRequestDetail
          key={matchKey}
          sessionId={sessionId}
          call={state.call}
          revisionKey={JSON.stringify([connection, state.revisionKey, state.at])}
          at={state.at}
          validateDetail={full => matchesTraceDetail(state.call, full, row, { sessionId, agentId })}
          approximate={!state.exact}
          summary={RequestSummary}
        />
      </TraceSectionStateProvider>
    </div>
  )
}
