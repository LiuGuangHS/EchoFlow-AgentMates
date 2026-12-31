import { useId, type ReactNode } from 'react'
import { ChevronRight, type LucideIcon } from 'lucide-react'
import { connectionSignal } from '@/api/connectionLifetime'
import { useToolDisclosure } from '@/components/chat/useToolDisclosure'
import { Button } from '@/components/ui/Button'
import { useExpertiseStore } from '@/stores/expertiseStore'

type Props = {
  disclosureKey: string
  label: string
  icon: LucideIcon
  warning: boolean
  children: ReactNode
}

export function ReviewSection({ disclosureKey, label, icon: Icon, warning, children }: Props) {
  const detailsId = useId()
  const { expanded, toggleExpanded } = useToolDisclosure(disclosureKey)
  const owner = connectionSignal()
  const scope = useExpertiseStore.getState().scope
  return (
    <div className="mt-1 w-full min-w-0 text-xs text-[var(--color-text-secondary)] [[data-touch-h5]_&_button]:min-h-11 [[data-touch-h5]_&_button]:min-w-11">
      <Button
        size="sm"
        variant="ghost"
        data-chat-disclosure="true"
        className="ml-1 min-h-fit max-w-[calc(100%-0.5rem)] py-1.5 text-left"
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={toggleExpanded}
      >
        <Icon
          size={15}
          strokeWidth={1.75}
          aria-hidden="true"
          className={warning ? 'shrink-0 text-[var(--color-warning)]' : 'shrink-0'}
        />
        <span>{label}</span>
        <ChevronRight
          size={14}
          strokeWidth={1.75}
          aria-hidden="true"
          className={`shrink-0 transition-transform motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
        />
      </Button>
      {expanded && (
        <div
          id={detailsId}
          onClickCapture={event => {
            // The next host can reuse the session ID before React removes these controls.
            const current = useExpertiseStore.getState()
            if (!owner.aborted && current.scope === scope && current.status === 'ready') return
            event.preventDefault()
            event.stopPropagation()
          }}
          className="ml-5 mt-1 border-l border-[var(--color-outline)] pl-3 pr-1 leading-5 [overflow-wrap:anywhere]"
        >
          {children}
        </div>
      )}
    </div>
  )
}
