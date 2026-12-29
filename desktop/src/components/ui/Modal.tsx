import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { isImeComposing } from '@/lib/ime'

// Dialogs and sheets are portaled to the body. A parent can receive the same
// document event first, even when the child ignores dismissal while busy.
function topDialog() {
  const dialogs = document.querySelectorAll<HTMLElement>('[aria-modal="true"]:not([hidden])')
  return dialogs[dialogs.length - 1]
}

function tabStops(dialog: HTMLElement) {
  const controls = dialog.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')
  return Array.from(controls).filter(element =>
    element.tabIndex >= 0 && !element.matches(':disabled, input[type="hidden"]') &&
    !element.closest('[hidden], [inert]') && element.checkVisibility?.({ visibilityProperty: true }) !== false,
  )
}

function focusDialog(dialog: HTMLElement) {
  const target = tabStops(dialog)[0] ?? dialog
  target.focus({ preventScroll: true })
}

type ModalProps = {
  open: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  width?: number
  footer?: ReactNode
  variant?: 'dialog' | 'media' | 'lightbox'
  className?: string
  typography?: 'editorial' | 'interface'
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 560,
  footer,
  variant = 'dialog',
  className = '',
  typography = 'editorial',
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog) return
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    focusDialog(dialog)

    return () => {
      if (document.activeElement !== document.body && !dialog.contains(document.activeElement)) return
      const parent = topDialog()
      // During StrictMode's effect replay this panel is still mounted.
      if (previousFocus?.isConnected && (!parent || parent === dialog || parent.contains(previousFocus))) {
        previousFocus.focus({ preventScroll: true })
      }
      // A successful action can remove or disable the control that opened it.
      if (parent && document.activeElement === document.body) focusDialog(parent)
    }
  }, [open])

  // A focused action that becomes disabled can leave focus on the body.
  useEffect(() => {
    const dialog = dialogRef.current
    const active = document.activeElement
    if (!dialog || (active !== document.body && !active?.matches(':disabled'))) return
    if (dialog === topDialog()) focusDialog(dialog)
  })

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' && event.key !== 'Escape') return
      if (event.defaultPrevented || isImeComposing(event)) return
      const dialog = dialogRef.current
      if (!dialog || dialog !== topDialog()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }

      const focusable = tabStops(dialog)
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }

      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const focusOutsideDialog = document.activeElement === dialog || !dialog.contains(document.activeElement)
      if (event.shiftKey && (document.activeElement === first || focusOutsideDialog)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || focusOutsideDialog)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-[var(--z-dialog)] flex items-center justify-center">
      {/* Backdrop */}
      <div
        className={`absolute inset-0 transition-opacity duration-200 ${variant === 'lightbox' ? 'bg-[var(--color-lightbox-scrim)]' : 'bg-[var(--color-modal-scrim)]'}`}
        onClick={onClose}
      />

      {/* Modal content */}
      <div
        ref={dialogRef}
        // 24px — the top of the handoff's corner scale, reserved for modals.
        // `dialog-panel`, not `glass-panel`: the fill has to be opaque on its
        // own rather than leaning on a blur that may never run.
        className={(variant === 'lightbox'
          ? 'relative flex h-dvh w-screen flex-col overflow-hidden text-[var(--color-media-fg)]'
          : variant === 'media'
          ? 'relative flex h-[calc(100dvh-24px)] w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[var(--radius-2xl)] bg-[var(--color-media-bg)] text-[var(--color-media-fg)]'
          : 'dialog-panel relative flex max-h-[85vh] flex-col rounded-[var(--radius-3xl)]') + (className ? ` ${className}` : '')}
        style={variant === 'lightbox' ? undefined : variant === 'media'
          ? { maxHeight: 'calc(100dvh - 24px)', maxWidth: 'calc(100vw - 24px)' }
          : { width, maxWidth: 'calc(100vw - 48px)' }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        {title && variant === 'dialog' && (
          <div className="flex items-start justify-between gap-4 px-6 pt-6 pb-0">
            <h2
              // 18px semibold: a dialog title names the task, it is not a page
              // headline. The old 22px bold out-shouted the dialog's own content.
              className="text-[18px] font-semibold leading-7 text-[var(--color-text-primary)]"
              style={{ fontFamily: typography === 'interface' ? 'inherit' : 'var(--font-headline)' }}
            >
              {title}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close dialog"
              className="-mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]"
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className={variant !== 'dialog'
          ? 'min-h-0 flex-1 overflow-hidden'
          : 'flex-1 overflow-y-auto px-6 py-4'}>
          {children}
        </div>

        {footer && (
          <div className="px-6 pb-6 pt-0 flex justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
