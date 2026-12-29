import { useId, useState } from 'react'
import { ChevronRight, FileDiff } from 'lucide-react'
import type { WorkspaceChangedFile } from '@/api/sessions'
import { Button } from '@/components/ui/Button'
import { WorkspaceChangedFiles } from '@/components/workbench/WorkspaceChangedFiles'
import { useTranslation } from '@/i18n'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'

type WorkspaceChangesFallbackProps = {
  sessionId: string
  /** Null means the workspace evidence could not be verified. */
  files: WorkspaceChangedFile[] | null
}

const COLLAPSED_COUNT = 5

/** Current workspace evidence is cumulative and has no turn baseline or undo. */
export function WorkspaceChangesFallback({ sessionId, files }: WorkspaceChangesFallbackProps) {
  const t = useTranslation()
  const filesId = useId()
  const [expanded, setExpanded] = useState(false)
  const [showAllFiles, setShowAllFiles] = useState(false)
  const visibleFiles = showAllFiles ? files : files?.slice(0, COLLAPSED_COUNT)
  const phone = isPhoneWorkspaceMode()

  return (
    <section
      aria-label={t('chat.workspaceChangesFallbackLabel')}
      className="mx-auto mb-5 mt-2.5 w-full max-w-[var(--chat-content-max-width)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]"
    >
      <div className="space-y-0.5 px-3 py-2.5">
        <h3 className="text-[13px] font-medium text-[var(--color-text-primary)]">
          {files?.length ? (
            <button
              type="button"
              data-chat-disclosure="true"
              aria-expanded={expanded}
              aria-controls={filesId}
              aria-label={t(expanded ? 'chat.turnChangesCollapse' : 'chat.turnChangesExpand', { count: files.length })}
              onClick={() => setExpanded((current) => !current)}
              className={`flex w-full items-center gap-2 rounded-[var(--radius-sm)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${phone ? 'min-h-11' : ''}`}
            >
              <FileDiff size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
              <span className="min-w-0 flex-1">{t('chat.workspaceChangesFallbackTitle', { count: files.length })}</span>
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" className={`shrink-0 text-[var(--color-text-tertiary)] transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`} />
            </button>
          ) : (
            <span className="flex items-center gap-2">
              <FileDiff size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
              {files === null
                ? t('chat.workspaceChangesFallbackLabel')
                : t('chat.workspaceChangesFallbackTitle', { count: files.length })}
            </span>
          )}
        </h3>
        <p role={files === null ? 'alert' : undefined} className="pl-[23px] text-xs leading-5 text-[var(--color-text-tertiary)]">
          {t(files === null ? 'chat.workspaceChangesFallbackUnavailable' : 'chat.workspaceChangesFallbackExplanation')}
        </p>
      </div>

      {files?.length === 0 ? (
        <p className="border-t border-[var(--color-border)] px-3 py-2 text-xs text-[var(--color-text-secondary)]">
          {t('chat.workspaceChangesFallbackEmpty')}
        </p>
      ) : null}

      <div id={filesId} hidden={!expanded}>
        {expanded && visibleFiles?.length ? (
          <WorkspaceChangedFiles key={sessionId} sessionId={sessionId} files={visibleFiles} />
        ) : null}

        {expanded && files && files.length > COLLAPSED_COUNT ? (
          <div className="border-t border-[var(--color-border)] px-1.5 py-1">
            <Button
              variant="ghost"
              size="sm"
              className={phone ? 'min-h-11' : undefined}
              aria-expanded={showAllFiles}
              onClick={() => setShowAllFiles((current) => !current)}
            >
              {t(showAllFiles ? 'chat.turnChangesShowLess' : 'chat.turnChangesShowMore', { count: files.length - COLLAPSED_COUNT })}
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  )
}
