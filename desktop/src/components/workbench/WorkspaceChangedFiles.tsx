import { useEffect, useId, useState } from 'react'
import { ChevronRight, FileDiff } from 'lucide-react'
import { isPhoneWorkspaceFile } from '../../../../src/shared/phoneWorkspace'
import { sessionsApi, type WorkspaceChangedFile, type WorkspaceDiffResult } from '@/api/sessions'
import { Button } from '@/components/ui/Button'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import { WorkspaceDiffSurface } from '@/components/workspace/WorkspaceDiffSurface'
import { PanelMessage } from '@/components/workspace/surfaces/PanelMessage'
import { useTranslation } from '@/i18n'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { openPhoneWorkspaceFile, phoneFileTarget } from '@/lib/systemFileOpen'
import { workspaceOpen } from '@/lib/workspace/openTarget'

/** A current workspace comparison never borrows a turn baseline or a Git review source. */
function WorkspaceFilePatch({ sessionId, path }: { sessionId: string; path: string }) {
  const t = useTranslation()
  const [result, setResult] = useState<WorkspaceDiffResult | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let current = true
    void sessionsApi.getWorkspaceDiff(sessionId, path).then(response => {
      if (!current) return
      const valid = response?.path === path && (response.state !== 'ok' || typeof response.diff === 'string')
      setResult(valid ? response : { state: 'error', path })
    }).catch(() => {
      if (current) setResult({ state: 'error', path })
    })
    return () => { current = false }
  }, [attempt, path, sessionId])

  if (!result) return <PanelMessage compact busy message={t('common.loading')} />
  if (result.state !== 'ok') {
    const message = result.state === 'error' ? t('mobile.diff.failed') : t('workspace.review.refUnavailable')
    return (
      <PanelMessage compact tone="error" message={message} action={
        <Button variant="ghost" className="min-h-11" onClick={() => {
          setResult(null)
          setAttempt(value => value + 1)
        }}>{t('common.retry')}</Button>
      } />
    )
  }
  if (!result.diff?.trim()) return <PanelMessage compact message={t('workspace.review.empty')} />
  // The shared surface renders a hover-only comment gutter even without a
  // comment handler. Keep its line numbers visible and its controls out of focus.
  return (
    <WorkspaceDiffSurface
      path={path}
      value={result.diff}
      mode="unified"
      wrapLines
      hideSingleFileHeader
      className="bg-[var(--color-surface)] [&_[data-diff-gutter-utility-slot]]:hidden [&_[data-diff-line-number]]:opacity-100! [&_button]:min-h-11"
    />
  )
}

/** Shared by the file sheet and the transcript's bounded workspace fallback. */
export function WorkspaceChangedFiles({ sessionId, files }: {
  sessionId: string
  files: WorkspaceChangedFile[]
}) {
  const t = useTranslation()
  const panelId = useId()
  const [expandedPath, setExpandedPath] = useState<string | null>(null)
  const phone = isPhoneWorkspaceMode()
  const openFile = phone ? openPhoneWorkspaceFile : workspaceOpen.file

  return (
    <ul className="border-t border-[var(--color-border)] px-1.5 py-1">
      {files.map(file => {
        const { path } = file
        const canCompare = phone && phoneFileTarget(sessionId, path)?.relPath === path &&
          (!file.oldPath || isPhoneWorkspaceFile(sessionId, file.oldPath))
        const expanded = canCompare && expandedPath === path
        return (
          <li key={path}>
            <div className="flex items-center">
              <button
                type="button"
                aria-label={t('chat.workspaceChangesFallbackOpenFile', { path })}
                title={path}
                disabled={canCompare && file.status === 'deleted'}
                onClick={() => openFile(sessionId, path)}
                className={`flex ${phone ? 'h-11' : 'h-8'} min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-sm)] px-1.5 text-left transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] disabled:line-through`}
              >
                <FileTypeIcon path={path} size={14} />
                <span className="min-w-0 flex-1 font-mono text-xs text-[var(--color-text-primary)]">
                  {canCompare && file.oldPath && (
                    <span className="block truncate text-[var(--color-text-tertiary)] line-through">{file.oldPath}</span>
                  )}
                  <span className="block truncate">{path}</span>
                </span>
                {!canCompare && <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />}
              </button>
              {canCompare && (
                <Button
                  variant="ghost"
                  size="sm"
                  data-chat-disclosure="true"
                  aria-label={t('workspace.diffGridLabel', { path })}
                  aria-expanded={expanded}
                  aria-controls={expanded ? panelId : undefined}
                  onClick={() => setExpandedPath(expanded ? null : path)}
                  className="min-h-11 min-w-11 shrink-0 tabular-nums"
                  icon={<FileDiff size={16} strokeWidth={1.75} aria-hidden="true" />}
                >
                  <span className="text-[var(--color-diff-added-text)]">+{file.additions}</span>
                  <span className="text-[var(--color-diff-removed-text)]">-{file.deletions}</span>
                  <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" className={expanded ? 'rotate-90' : undefined} />
                </Button>
              )}
            </div>
            {expanded && (
              <div id={panelId}>
                <WorkspaceFilePatch sessionId={sessionId} path={path} />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
