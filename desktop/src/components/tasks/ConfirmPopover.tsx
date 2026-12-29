import { Popover } from '@base-ui/react/popover'
import { useRef, type RefObject } from 'react'
import { Button } from '@/components/ui/Button'

type ConfirmPopoverProps = {
  anchor: RefObject<HTMLButtonElement>
  fallbackFocus: RefObject<HTMLButtonElement>
  taskName: string
  message: string
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  cancelLabel: string
  confirmVariant?: 'primary' | 'danger'
}

export function ConfirmPopover({
  anchor,
  fallbackFocus,
  taskName,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  cancelLabel,
  confirmVariant = 'primary',
}: ConfirmPopoverProps) {
  const cancel = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(true)

  return (
    <Popover.Root
      open
      modal="trap-focus"
      onOpenChange={(open, { reason, event }) => {
        if (open) return
        // The run trigger handles its own second click.
        if (reason === 'outside-press' && event.target instanceof Node && anchor.current?.contains(event.target)) return
        restoreFocus.current = reason !== 'outside-press' && reason !== 'focus-out'
        onCancel()
      }}
    >
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          positionMethod="fixed"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-[var(--z-popover)]"
        >
          <Popover.Popup
            initialFocus={cancel}
            finalFocus={() => {
              if (!restoreFocus.current) return false
              return anchor.current?.disabled ? fallbackFocus.current : anchor.current
            }}
            className="glass-panel max-h-[var(--available-height)] w-60 max-w-[var(--available-width)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] p-3"
          >
            <Popover.Description className="mb-1 text-[13px] font-medium leading-5 text-[var(--color-text-primary)] [overflow-wrap:anywhere]">
              {taskName}
            </Popover.Description>
            <Popover.Title render={<p />} className="mb-3 text-[13px] leading-[1.5] text-[var(--color-text-secondary)]">
              {message}
            </Popover.Title>
            <div className="flex flex-wrap justify-end gap-1.5 [[data-touch-h5]_&>button]:min-h-11 [[data-touch-h5]_&>button]:min-w-11">
              <Popover.Close render={<Button ref={cancel} variant="ghost" size="sm" />}>
                {cancelLabel}
              </Popover.Close>
              <Button variant={confirmVariant} size="sm" onClick={onConfirm}>{confirmLabel}</Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
