import { createPortal } from 'react-dom'
import { Fragment, useLayoutEffect, useRef } from 'react'
import { Globe, ExternalLink, FileText, Copy } from 'lucide-react'
import { useAnchoredPosition } from '@/hooks/useAnchoredPosition'
import { useMenuKeyboard } from '@/components/workbench/menuKeyboard'
import { useDismissable } from '@/hooks/useDismissable'
import { cx } from '@/lib/cx'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { isTouchH5Document } from '@/lib/touchH5'
import { TargetIcon } from './TargetIcon'
import type { OpenWithItem } from '../../lib/openWithItems'

type Props = {
  items: OpenWithItem[]
  anchor: { top: number; bottom: number; left: number; right: number }
  onClose: () => void
  // Optional trigger element to exclude from outside-close detection. When the
  // user clicks the same trigger that opened this menu, the trigger's own
  // click handler is responsible for toggling — don't double-close here.
  triggerEl?: HTMLElement | null
  /** Context-menu links restore focus but still dismiss on a normal click. */
  returnFocusEl?: HTMLElement
}

const viewportMargin = 8

function ItemIcon({ item }: { item: OpenWithItem }) {
  if (item.target) return <TargetIcon target={item.target} size={16} />
  if (item.icon === 'in-app-browser') return <Globe size={16} strokeWidth={1.75} />
  if (item.icon === 'preview') return <FileText size={16} strokeWidth={1.75} />
  if (item.icon === 'copy') return <Copy size={16} strokeWidth={1.75} />
  return <ExternalLink size={16} strokeWidth={1.75} />
}

export function OpenWithMenu({ items, anchor, onClose, triggerEl, returnFocusEl }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const touch = isPhoneWorkspaceMode() || isTouchH5Document()
  const { style: positionStyle, ready } = useAnchoredPosition({
    open: true,
    // Callers capture the anchor before the async lookup of available targets.
    anchorRect: {
      left: anchor.left,
      right: anchor.right,
      top: Math.min(anchor.top, window.innerHeight - viewportMargin),
      bottom: Math.max(anchor.bottom, viewportMargin),
    },
    floatingRef: ref,
    placement: 'bottom-end',
    viewportMargin,
    // The list is bounded, but not tightly: a document type with several
    // associated applications still runs past a short window.
    clampHeight: true,
  })

  // The portal is outside the app shell. A keyboard or pinch zoom can shrink
  // and pan the visible area without a window resize.
  useLayoutEffect(() => {
    const menu = ref.current
    const viewport = window.visualViewport
    if (!touch || !ready || !menu || !viewport) return
    const fit = () => {
      const width = Math.max(0, viewport.width - 2 * viewportMargin)
      const height = Math.max(0, viewport.height - 2 * viewportMargin)
      const left = viewport.offsetLeft + viewportMargin
      const top = viewport.offsetTop + viewportMargin
      menu.style.minWidth = `${Math.min(220, width)}px`
      menu.style.maxWidth = `${Math.min(300, width)}px`
      menu.style.maxHeight = `${height}px`
      const rect = menu.getBoundingClientRect()
      menu.style.left = `${Math.max(left, Math.min(Number(positionStyle.left), left + width - rect.width))}px`
      menu.style.top = `${Math.max(top, Math.min(Number(positionStyle.top), top + height - rect.height))}px`
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [touch, ready, positionStyle.left, positionStyle.top])

  // The hook takes a ref; this component is handed the raw trigger element by
  // its callers. Only the dismiss handler reads it, and it does so at event
  // time, so mirroring it into a ref here is safe.
  const triggerRef = useRef<HTMLElement | null>(null)
  triggerRef.current = triggerEl ?? null
  const focusRef = useRef<HTMLElement | null>(null)
  focusRef.current = returnFocusEl ?? triggerEl ?? null

  const onKeyDown = useMenuKeyboard({
    open: ready,
    menuRef: ref,
    triggerRef: focusRef,
    onClose,
  })

  useDismissable({
    open: true,
    refs: [ref],
    triggerRef,
    onDismiss: onClose,
    stopEscapePropagation: true,
    // Desktop chat triggers toggle on click and rely on the bubbling mousedown.
    event: touch ? 'pointerdown' : 'mousedown',
    capture: touch,
    closeOnViewportChange: true,
  })

  return createPortal(
    <div
      ref={ref}
      role="menu"
      onKeyDown={onKeyDown}
      className={cx(
        'min-w-[min(220px,calc(100vw-16px))] max-w-[min(300px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]',
        // Moving a fixed, auto-width menu can otherwise change where its labels wrap.
        touch && 'w-max overflow-x-hidden',
      )}
      style={{ ...positionStyle, zIndex: 'var(--z-dropdown)' }}
    >
      {items.map((item) => (
        <Fragment key={item.id}>
          {item.separatorBefore && (
            <div className="mx-1 my-1 border-t border-[var(--color-border)]" role="separator" />
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onClick={() => { item.onSelect(); onClose() }}
            className={cx(
              'flex w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[13px] text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:bg-[var(--color-surface-hover)] focus-visible:outline-none',
              touch ? 'min-h-11' : 'min-h-8',
            )}
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--color-text-tertiary)]"><ItemIcon item={item} /></span>
            <span className={cx('min-w-0', touch ? '[overflow-wrap:anywhere]' : 'truncate')}>{item.label}</span>
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  )
}
