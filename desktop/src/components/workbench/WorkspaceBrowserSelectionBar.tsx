import { CircleAlert, Send, Trash2, Undo2 } from 'lucide-react'
import { useId } from 'react'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useTranslation } from '@/i18n'
import { usePreviewSelectionStore } from '@/stores/previewSelectionStore'
import { discardBrowserSelections, sendBrowserSelections, undoBrowserSelection } from '@/lib/workspace/browserSelections'

type SelectionCommand = (isCurrent: () => boolean) => Promise<unknown>

export function WorkspaceBrowserSelectionBar({
  sessionId, browserTabId, runOnPage = command => command(() => true),
}: {
  sessionId: string
  browserTabId: string
  runOnPage?: (command: SelectionCommand) => Promise<unknown>
}) {
  const t = useTranslation()
  const issueId = useId()
  const draft = usePreviewSelectionStore(state => state.bySession[browserTabId])
  const pending = usePreviewSelectionStore(state => state.pending[browserTabId])
  if (!draft?.items.length) return null
  const count = t('browser.selection.draftCount', { count: draft.items.length })
  const uncertain = draft.deliveryIssue === 'uncertain'
  return (
    <div role="region" aria-label={count} className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-[var(--color-border)] bg-[var(--color-surface)] py-1 pl-3 pr-2">
      {draft.deliveryIssue && (
        <div role="alert" id={issueId} className="flex basis-full items-start gap-1.5 pt-1 text-xs leading-4 text-[var(--color-text-primary)]">
          <CircleAlert
            aria-hidden="true"
            size={14}
            strokeWidth={1.75}
            className={uncertain ? 'shrink-0 text-[var(--color-warning)]' : 'shrink-0 text-[var(--color-error)]'}
          />
          {t(uncertain ? 'settings.runtime.native.unknown' : 'browser.selection.notSent')}
        </div>
      )}
      <span aria-live="polite" className="min-w-0 flex-1 truncate text-xs text-[var(--color-text-primary)]">{count}</span>
      <IconButton
        icon={<Undo2 size={14} strokeWidth={1.75} />}
        label={t('browser.selection.undo')}
        size="xs"
        disabled={!!pending}
        loading={pending === 'undo'}
        onClick={() => void runOnPage(current => undoBrowserSelection(browserTabId, current))}
      />
      <IconButton
        icon={<Trash2 size={14} strokeWidth={1.75} />}
        label={t('browser.selection.clear')}
        size="xs"
        disabled={!!pending}
        loading={pending === 'clear'}
        onClick={() => void runOnPage(current => discardBrowserSelections(browserTabId, draft, current))}
      />
      <Button
        size="sm"
        aria-describedby={draft.deliveryIssue ? issueId : undefined}
        icon={<Send size={12} strokeWidth={2} />}
        loading={pending === 'send'}
        disabled={!!pending}
        onClick={() => void runOnPage(current => sendBrowserSelections(sessionId, browserTabId, current))}
      >
        {t('browser.selection.sendBatch', { count: draft.items.length })}
      </Button>
    </div>
  )
}
