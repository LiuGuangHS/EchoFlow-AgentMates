import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { LoadingState } from '@/components/ui/LoadingState'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { phoneFileTarget } from '@/lib/systemFileOpen'
import { connectionSignal } from '../../api/connectionLifetime'
import { sessionsApi, type TurnCheckpointDiffResult } from '../../api/sessions'
import { WorkspaceDiffSurface } from '../workspace/WorkspaceDiffSurface'
import { PanelMessage } from '../workspace/surfaces/PanelMessage'

type Props = {
  sessionId: string
  targetUserMessageId: string
  userMessageIndex?: number
  /** Workspace-relative paths of the files this turn changed, in card order. */
  paths: string[]
  /** The file to show; null closes the sheet. */
  openPath: string | null
  onOpenPathChange: (path: string | null) => void
}

/** A choice to see live content belongs only to this opening of this file. */
export function MobileTurnDiffSheet(props: Props) {
  const { sessionId, targetUserMessageId, userMessageIndex, openPath } = props
  if (!openPath) return null
  const key = JSON.stringify([sessionId, targetUserMessageId, userMessageIndex, openPath])
  return <OpenFileDiff key={key} {...props} openPath={openPath} />
}

function OpenFileDiff({
  sessionId,
  targetUserMessageId,
  userMessageIndex,
  paths,
  openPath,
  onOpenPathChange,
}: Props & { openPath: string }) {
  const t = useTranslation()
  const [current, setCurrent] = useState(false)
  const [result, setResult] = useState<TurnCheckpointDiffResult | null>(null)
  // The frozen turn and any later live read must belong to the same connection.
  const [phone] = useState(getPhoneWorkspace)
  const [owner] = useState(() => phone && connectionSignal())
  const index = paths.indexOf(openPath)
  const source = t(current ? 'chat.turnChangesCurrentWorkspaceDiff' : 'workspace.review.sourceTurn')

  useEffect(() => {
    let cancelled = false
    const retired = () => phone && (owner?.aborted || !phone.connected || phone !== getPhoneWorkspace())
    const retire = () => {
      cancelled = true
      setResult({ state: 'error', path: openPath })
    }
    if (retired()) {
      retire()
      return
    }
    owner?.addEventListener('abort', retire, { once: true })
    const request = current
      ? sessionsApi.getWorkspaceDiff(sessionId, openPath)
      : sessionsApi.getTurnCheckpointDiff(sessionId, targetUserMessageId, openPath, userMessageIndex, true)
    void request
      .then((response) => {
        if (cancelled) return
        const wrongFile = current && response?.path !== openPath
        // An empty frozen turn can omit its patch. A requested live read must supply one.
        const invalidPatch = response?.state === 'ok' && (current || response.diff !== undefined) &&
          typeof response.diff !== 'string'
        if (retired() || !response || wrongFile || invalidPatch) retire()
        else setResult(response)
      })
      .catch((error: unknown) => {
        if (!cancelled) setResult({ state: 'error', path: openPath, error: error instanceof Error ? error.message : undefined })
      })
    return () => {
      cancelled = true
      owner?.removeEventListener('abort', retire)
    }
  }, [current, openPath, owner, phone, sessionId, targetUserMessageId, userMessageIndex])

  const target = result?.target
  const sameTurn = !target || (target.targetUserMessageId === targetUserMessageId &&
    (userMessageIndex === undefined || target.userMessageIndex === userMessageIndex))
  const matchesSnapshot = result?.path === openPath && sameTurn
  const missingSnapshot = !current && result?.state === 'missing' && !result.error && matchesSnapshot
  // Older paired hosts cannot identify which turn is missing.
  const legacyPaired = missingSnapshot && !phone?.projectRoot && !target
  const canCompareCurrent = phone && missingSnapshot && !legacyPaired && index >= 0 &&
    phoneFileTarget(sessionId, openPath, result.workDir)?.relPath === openPath
  const validPatch = result?.state === 'ok' && (!phone || current || matchesSnapshot)

  function comparisonMessage() {
    if (result?.state === 'error' || result?.state === 'not_git_repo') {
      return phone ? t('mobile.diff.failed') : result.error ?? t('mobile.diff.failed')
    }
    if (!phone || legacyPaired) return t('mobile.diff.empty')
    if (missingSnapshot) return t('workspace.review.historyUnavailable')
    return t(validPatch ? 'workspace.review.empty' : 'workspace.review.refUnavailable')
  }

  return (
    <MobileBottomSheet
      open
      onClose={() => onOpenPathChange(null)}
      title={<>
        {phone && <span className="block text-xs text-[var(--color-text-secondary)]">{source}</span>}
        <span className="block truncate font-mono text-[13px]">{openPath}</span>
      </>}
      ariaLabel={phone ? `${source} ${openPath}` : openPath}
      closeLabel={t('common.close')}
      testId="mobile-turn-diff-sheet"
      panelClassName={phone ? '[&>div:first-child_button]:min-h-11 [&>div:first-child_button]:min-w-11' : undefined}
      tall
      headerExtra={paths.length > 1 ? (
        <div className="flex items-center justify-between gap-2">
          <IconButton
            size="2xl"
            tone="secondary"
            icon={<ChevronLeft size={18} strokeWidth={1.75} aria-hidden="true" />}
            label={t('mobile.diff.previous')}
            disabled={index <= 0}
            onClick={() => onOpenPathChange(paths[index - 1] ?? null)}
          />
          <span className="text-[12px] tabular-nums text-[var(--color-text-tertiary)]">
            {t('mobile.approval.position', { index: index + 1, total: paths.length })}
          </span>
          <IconButton
            size="2xl"
            tone="secondary"
            icon={<ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />}
            label={t('mobile.diff.next')}
            disabled={index < 0 || index >= paths.length - 1}
            onClick={() => onOpenPathChange(paths[index + 1] ?? null)}
          />
        </div>
      ) : undefined}
    >
      {!result ? (
        <LoadingState label={t('common.loading')} variant="inline" size="md" className="py-10" />
      ) : validPatch && result.diff?.trim() ? (
        <WorkspaceDiffSurface
          value={result.diff}
          path={openPath}
          mode="unified"
          readOnly={!!phone}
          wrapLines
          hideSingleFileHeader
          className={phone
            ? 'bg-[var(--color-surface)] [&_[data-diff-gutter-utility-slot]]:hidden [&_[data-diff-line-number]]:opacity-100! [&_button]:min-h-11'
            : 'bg-[var(--color-surface)]'}
        />
      ) : (
        <PanelMessage
          message={comparisonMessage()}
          tone={result.state === 'error' || result.state === 'not_git_repo' ? 'error' : 'muted'}
          action={canCompareCurrent && (
            <Button variant="secondary" className="min-h-11" onClick={() => {
              setResult(null)
              setCurrent(true)
            }}>
              {t('chat.turnChangesCurrentWorkspaceDiff')}
            </Button>
          )}
        />
      )}
    </MobileBottomSheet>
  )
}
