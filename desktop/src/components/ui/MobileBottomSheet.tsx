import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { isImeComposing } from '@/lib/ime'
import { isTouchH5Document } from '@/lib/touchH5'
import { IconButton } from './IconButton'

const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'])

/**
 * On a touch device, focusing a field raises the soft keyboard, so focus is not
 * handed back to one unasked. A keyboard user on a narrow desktop window has no
 * soft keyboard and wants to land back in the field they left.
 */
function wouldRaiseSoftKeyboard(element: Element): boolean {
  if (!isTouchH5Document()) return false
  if (element instanceof HTMLTextAreaElement) return true
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(element.type)
  return element.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

type Props = {
  open: boolean
  onClose: () => void
  title: ReactNode
  children: ReactNode
  closeLabel?: string
  headerExtra?: ReactNode
  footer?: ReactNode
  id?: string
  role?: string
  ariaLabel?: string
  contentClassName?: string
  panelClassName?: string
  panelRef?: Ref<HTMLDivElement>
  testId?: string
  /**
   * Nearly the full screen, for content read in full before acting on it (a
   * plan to approve, a set of questions). The default stops at 78% so the page
   * it was opened from stays in view above it.
   */
  tall?: boolean
}

function topPanel() {
  const panels = document.querySelectorAll<HTMLElement>('[aria-modal="true"]:not([hidden]), [data-mobile-sheet]:not([hidden])')
  return panels[panels.length - 1]
}

function canFocus(element: HTMLElement) {
  if (!element.isConnected || element.matches(':disabled, input[type="hidden"]')) return false
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (element.checkVisibility) return element.checkVisibility({ visibilityProperty: true })
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

function wrapTab(panel: HTMLElement, event: KeyboardEvent) {
  const controls = panel.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]')
  const stops = Array.from(controls).filter(control =>
    (control.tabIndex >= 0 || (control.isContentEditable && !control.hasAttribute('tabindex'))) && canFocus(control),
  )
  const active = document.activeElement
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (active !== panel && panel.contains(active) && active !== (event.shiftKey ? first : last)) return
  event.preventDefault()
  const target = (event.shiftKey ? last : first) ?? panel
  target.focus()
}

const InsideSheet = createContext(false)

export function MobileBottomSheet({ open, ...props }: Props) {
  // React inserts nested portals child-first on a simultaneous mount. Mount
  // the inner one after its parent so visual order and phone back agree.
  const nested = useContext(InsideSheet)
  const [ready, setReady] = useState(!nested)
  useLayoutEffect(() => {
    if (nested) setReady(true)
  }, [nested])
  if (!open || !ready) return null
  return <InsideSheet.Provider value><OpenSheet {...props} /></InsideSheet.Provider>
}

function OpenSheet({
  onClose,
  title,
  children,
  closeLabel = 'Close',
  headerExtra,
  footer,
  id,
  role = 'dialog',
  ariaLabel,
  contentClassName = '',
  panelClassName = '',
  panelRef,
  testId,
  tall = false,
}: Omit<Props, 'open'>) {
  const scrimRef = useRef<HTMLDivElement>(null)
  const composing = useRef<EventTarget | null>(null)
  const ignoreScrimClick = useRef(false)
  // Capture once per opening, before a descendant's autoFocus runs.
  const [opener] = useState(() => document.activeElement)

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return
      if (event.defaultPrevented || composing.current === event.target || isImeComposing(event)) return
      const panel = scrimRef.current?.firstElementChild
      if (!(panel instanceof HTMLElement) || panel !== topPanel()) return
      if (event.key === 'Tab') {
        wrapTab(panel, event)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  // A modal dialog takes focus when it opens (so a keyboard or screen reader
  // user lands in it, not on the page it covers) and gives it back when it
  // closes. A child that already took focus keeps it.
  useEffect(() => {
    const panel = scrimRef.current?.firstElementChild
    if (!(panel instanceof HTMLElement)) return
    if (panel === topPanel() && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true })
    return () => {
      // StrictMode replays effects with the panel still attached. Another
      // sheet or a completed action may also have chosen a new focus target.
      if (panel.isConnected || document.activeElement !== document.body) return
      const parent = topPanel()
      if (opener instanceof HTMLElement && (!parent || parent.contains(opener)) &&
          canFocus(opener) && !wouldRaiseSoftKeyboard(opener)) {
        opener.focus({ preventScroll: true })
      }
      if (parent && document.activeElement === document.body) parent.focus({ preventScroll: true })
    }
  }, [opener])

  return createPortal(
    <div
      ref={scrimRef}
      className="fixed inset-0 z-[var(--z-sheet)] bg-[var(--color-overlay-scrim)]"
      onPointerDownCapture={event => { ignoreScrimClick.current = event.target !== event.currentTarget }}
      onPointerCancelCapture={() => { ignoreScrimClick.current = true }}
      onClick={event => {
        // A drag out of the panel can click its common ancestor. The phone
        // back action also clicks this scrim, without a pointer sequence.
        if (event.target !== event.currentTarget || (event.detail && ignoreScrimClick.current)) return
        onClose()
      }}
    >
      <div
        ref={panelRef}
        data-mobile-sheet=""
        id={id}
        role={role}
        aria-modal={role === 'dialog' ? true : undefined}
        aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}
        data-testid={testId}
        tabIndex={-1}
        className={`absolute inset-x-0 bottom-0 flex ${tall ? 'max-h-[92dvh]' : 'max-h-[min(78dvh,640px)]'} min-h-0 flex-col overflow-hidden rounded-t-[var(--radius-xl)] border-x-0 border-y border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-overlay)] focus:outline-none ${panelClassName}`}
        onClick={(event) => event.stopPropagation()}
        onCompositionStartCapture={event => { composing.current = event.target }}
        onCompositionEndCapture={() => { composing.current = null }}
        onBlurCapture={() => { composing.current = null }}
      >
        <div className="shrink-0 border-b border-[var(--color-border)] px-4 py-3">
          <div className="flex min-h-10 items-center justify-between gap-3">
            <div className="min-w-0 text-[13px] font-semibold text-[var(--color-text-primary)]">
              {title}
            </div>
            <IconButton
              icon={<X size={18} strokeWidth={1.75} aria-hidden="true" />}
              label={closeLabel}
              size="2xl"
              tone="secondary"
              shape="circle"
              showTooltip={false}
              onClick={onClose}
            />
          </div>
          {headerExtra && (
            <div className="mt-3">
              {headerExtra}
            </div>
          )}
        </div>

        <div className={`min-h-0 flex-1 overflow-y-auto ${contentClassName}`}>
          {children}
        </div>

        {footer && (
          <div className="shrink-0 border-t border-[var(--color-border)]">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
