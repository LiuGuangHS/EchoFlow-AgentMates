import { Popover } from '@base-ui/react/popover'
import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/Button'
import { useAnchoredPosition } from '@/hooks/useAnchoredPosition'
import { useDismissable } from '@/hooks/useDismissable'
import { cx } from '@/lib/cx'

const anchorGap = 6
const viewportMargin = 8

type TaskPopoverProps = {
  id: string
  anchor: RefObject<HTMLButtonElement>
  onCancel: () => void
}

export function TaskActionPopover({
  id, anchor, fallbackFocus, onCancel, label, taskName, message, children,
}: TaskPopoverProps & {
  label: string
  taskName?: string
  message?: string
  fallbackFocus?: RefObject<HTMLButtonElement>
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const messageId = useId()
  const { style, ready } = useAnchoredPosition({
    open: true, anchorRef: anchor, floatingRef: panelRef, placement: 'bottom-end', clampHeight: true,
    offset: anchorGap, viewportMargin,
  })
  useDismissable({
    open: true, refs: [panelRef], triggerRef: anchor, onDismiss: onCancel,
    stopEscapePropagation: true, closeOnViewportChange: true,
  })

  // Panning or zooming can change which side fits without resizing the layout viewport.
  useLayoutEffect(() => {
    const panel = panelRef.current
    const trigger = anchor.current
    const viewport = window.visualViewport
    if (!ready || !viewport || !panel || !trigger) return
    const fit = () => {
      const width = Math.max(0, viewport.width - 2 * viewportMargin)
      const height = Math.max(0, viewport.height - 2 * viewportMargin)
      const left = viewport.offsetLeft + viewportMargin
      const top = viewport.offsetTop + viewportMargin
      panel.style.maxWidth = `${width}px`
      panel.style.maxHeight = `${height}px`
      // Measure after wrapping the task name and warning to the visible width.
      const rect = panel.getBoundingClientRect()
      const button = trigger.getBoundingClientRect()
      const below = button.bottom + anchorGap
      const above = button.top - anchorGap - rect.height
      const maxTop = top + height - rect.height
      const preferredTop = below > maxTop && above >= top ? above : below
      panel.style.left = `${Math.max(left, Math.min(button.right - rect.width, left + width - rect.width))}px`
      panel.style.top = `${Math.max(top, Math.min(preferredTop, maxTop))}px`
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [ready, anchor])

  useEffect(() => {
    if (!ready) return
    const trigger = anchor.current
    panelRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    return () => {
      // The confirmation replaces the actions panel under the same controls ID.
      if (document.activeElement !== document.body || document.getElementById(id)) return
      const target = trigger?.disabled ? fallbackFocus?.current : trigger
      target?.focus({ preventScroll: true })
    }
  }, [ready, anchor, fallbackFocus, id])

  return createPortal(
    <div
      id={id}
      ref={panelRef}
      role="dialog"
      aria-label={label}
      aria-describedby={message ? messageId : undefined}
      style={style}
      onBlur={event => {
        const next = event.relatedTarget
        if (next instanceof Node && next !== anchor.current && !event.currentTarget.contains(next)) onCancel()
      }}
      className={cx(
        'glass-panel max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)]',
        message ? 'z-[var(--z-popover)] w-72 p-3' : 'z-[var(--z-dropdown)] w-44 p-1',
      )}
    >
      {taskName && <p className="mb-1 text-[13px] font-medium leading-5 text-[var(--color-text-primary)] [overflow-wrap:anywhere]">{taskName}</p>}
      {message && <p id={messageId} className="mb-2.5 text-[13px] leading-[1.5] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">{message}</p>}
      {children}
    </div>,
    document.body,
  )
}

type ConfirmPopoverProps = TaskPopoverProps & {
  touch: boolean
  fallbackFocus: RefObject<HTMLButtonElement>
  taskName: string
  message: string
  confirmLabel: string
  onConfirm: () => void
  cancelLabel: string
  confirmVariant?: 'primary' | 'danger'
}

export function ConfirmPopover({
  id,
  touch,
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

  if (touch) {
    const actionClass = 'min-h-11 min-w-11 max-w-full'
    return (
      <TaskActionPopover
        id={id}
        anchor={anchor}
        fallbackFocus={fallbackFocus}
        label={confirmLabel}
        taskName={taskName}
        message={message}
        onCancel={onCancel}
      >
        <div className="flex flex-wrap justify-end gap-1.5">
          <Button variant="ghost" size="sm" className={actionClass} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant={confirmVariant} size="sm" className={actionClass} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </TaskActionPopover>
    )
  }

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
            id={id}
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
