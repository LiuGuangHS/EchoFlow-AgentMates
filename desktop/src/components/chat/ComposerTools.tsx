import { useId, useRef, type ComponentProps } from 'react'
import { Plus } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { useDismissable, type DismissReason } from '@/hooks/useDismissable'
import { useTranslation } from '@/i18n'
import { ComposerCapabilityMenu } from './ComposerCapabilityMenu'
import { MobileComposerSheet } from './MobileComposerSheet'

type Props = Omit<ComponentProps<typeof MobileComposerSheet>, 'menuId' | 'onClose'> & {
  mobile: boolean
  onOpenChange: (open: boolean) => void
}

export function ComposerTools({ mobile, open, onOpenChange, settings, ...menu }: Props) {
  const t = useTranslation()
  const panelId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  // A selection hands focus to the editor or the next control. Only Escape
  // returns it to the button. The portalled phone sheet manages its own focus.
  const close = (reason?: DismissReason) => {
    onOpenChange(false)
    if (reason === 'escape') triggerRef.current?.focus({ preventScroll: true })
  }
  useDismissable({
    open: open && !mobile,
    refs: [containerRef],
    onDismiss: close,
  })

  return (
    <div
      ref={containerRef}
      className="relative shrink-0"
      onBlur={event => {
        if (open && !mobile && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
          onOpenChange(false)
        }
      }}
    >
      <IconButton
        ref={triggerRef}
        icon={<Plus size={mobile ? 18 : 16} strokeWidth={1.75} aria-hidden="true" />}
        label={t('chat.composerTools')}
        showTooltip={false}
        size={mobile ? '2xl' : 'sm'}
        bordered={!mobile}
        tone="muted"
        aria-haspopup={mobile ? 'dialog' : undefined}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className={mobile ? undefined : 'bg-[var(--color-surface-container-low)] shadow-[var(--shadow-raised)] aria-expanded:bg-[var(--color-surface-hover)]'}
        onClick={() => onOpenChange(!open)}
      />
      {mobile ? (
        <MobileComposerSheet {...menu} menuId={panelId} settings={settings} open={open} onClose={() => onOpenChange(false)} />
      ) : open && (
        <ComposerCapabilityMenu {...menu} id={panelId} onClose={close} />
      )}
    </div>
  )
}
