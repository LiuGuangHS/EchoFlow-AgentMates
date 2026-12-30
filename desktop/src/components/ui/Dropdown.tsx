import {
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'

import { createPortal } from 'react-dom'
import { useRender } from '@base-ui/react/use-render'
import { useAnchoredPosition } from '@/hooks/useAnchoredPosition'

import { Check } from 'lucide-react'

import { useDismissable } from '@/hooks/useDismissable'
import { useRoomAbove } from '@/hooks/useRoomAbove'
import { cx } from '@/lib/cx'
import { isImeComposing } from '@/lib/ime'

type DropdownItem<T extends string> = {
  value: T
  label: string
  description?: string
  icon?: ReactNode
  disabled?: boolean
}

type DropdownProps<T extends string> = {
  items: ReadonlyArray<DropdownItem<T>>
  value: T
  onChange: (value: T) => void
  trigger: ReactNode
  /**
   * Names the control for screen readers. Optional for compatibility with the
   * existing call sites, but pass it: without one the trigger is announced as
   * just "button".
   */
  label?: string
  width?: CSSProperties['width']
  maxHeight?: CSSProperties['maxHeight']
  align?: 'left' | 'right'
  placement?: 'bottom' | 'top'
  /** Jump to selectable options when the list starts or ends with a disabled placeholder. */
  skipDisabledOnHomeEnd?: boolean
  className?: string
  /** Keep the menu inside the viewport and outside clipping containers. */
  portal?: boolean
}

/**
 * A single-select dropdown with rich option rows.
 *
 * Prefer `SelectField` for plain text options — the native control brings
 * type-ahead, mobile pickers and platform behavior for free. Use this when
 * options need icons or a description line.
 *
 * The listbox semantics and keyboard handling here were previously absent: the
 * trigger was a `<div onClick>` (not focusable, not activated by Enter or
 * Space), the panel had no role, and arrow keys did nothing.
 *
 * **Contract for `trigger`**: it must reach a real DOM element. Base UI
 * composes its ref and handlers with the dropdown's ARIA state and events.
 * A plain `<button>` works. A custom component works only if it is wrapped in
 * `forwardRef` *and* spreads the rest of its props onto the DOM node —
 * otherwise the handlers land nowhere and the dropdown silently never opens.
 * That is exactly what happened to `market/FilterBar`'s filter chips. The
 * development-only check below turns that silence into a console warning.
 */
export function Dropdown<T extends string>({
  items,
  value,
  onChange,
  trigger,
  label,
  width = 320,
  maxHeight,
  align = 'left',
  placement = 'bottom',
  skipDisabledOnHomeEnd = false,
  className = '',
  portal = true,
}: DropdownProps<T>) {
  const [popup, setPopup] = useState<{ host: Element; anchorWidth?: number } | null>(null)
  const open = popup !== null
  const search = useRef({ prefix: '', time: 0 })
  const pointerNavigation = useRef(false)
  // A refresh may move the same value or put another option in its old slot.
  // Home/End can focus disabled rows, but a change in availability retires the target.
  const [activeItem, setActiveItem] = useState<{ value: T; disabled: boolean }>()
  const activeIndex = activeItem
    ? items.findIndex(item => item.value === activeItem.value && !!item.disabled === activeItem.disabled)
    : -1
  const highlight = (item: DropdownItem<T> | undefined, pointer = false) => {
    pointerNavigation.current = pointer
    setActiveItem(item && { value: item.value, disabled: !!item.disabled })
  }
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const listId = useId()
  const inlineTop = !portal && placement === 'top' && typeof maxHeight === 'number'
  const [measureList, room, side] = useRoomAbove<HTMLDivElement>({
    allowBelow: true,
    preferredHeight: inlineTop ? maxHeight : undefined,
  })
  const setInlineListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node
    measureList(node)
  }, [measureList])
  const anchored = useAnchoredPosition({
    open: open && portal,
    anchorRef: triggerRef,
    floatingRef: listRef,
    placement: `${placement}-${align === 'right' ? 'end' : 'start'}`,
    clampHeight: 'side',
  })

  const triggerDisabled = () => triggerRef.current?.matches(':disabled, [aria-disabled="true"]')

  const show = () => {
    if (triggerDisabled()) return
    search.current = { prefix: '', time: 0 }
    const anchor = triggerRef.current
    setPopup({
      host: anchor?.closest('[data-modal-surface="dialog"]') ?? document.body,
      anchorWidth: portal && width === '100%' ? anchor?.getBoundingClientRect().width : undefined,
    })
  }

  const close = useCallback(() => {
    setPopup(null)
    setActiveItem(undefined)
    // Return focus to the trigger. Of the 28 hand-rolled dropdowns, exactly one
    // did this; everywhere else closing a menu dropped the keyboard user back
    // at the top of the document.
    triggerRef.current?.focus({ preventScroll: true })
  }, [])

  // A loading button or disabled fieldset can change the DOM state even for the same trigger.
  useLayoutEffect(() => {
    if (open && triggerDisabled()) close()
  })

  useDismissable({
    open,
    refs: [containerRef, listRef],
    closeOnViewportChange: portal,
    onDismiss: close,
    // Dropdowns routinely open inside a Modal. Without this, one Escape closes
    // the dropdown and the dialog behind it.
    stopEscapePropagation: true,
  })

  // A portalled list is hidden during measurement. Chromium ignores focus
  // until the position commits, leaving arrow keys on the trigger.
  const listVisible = open && (!portal || anchored.ready)
  useEffect(() => {
    if (!listVisible) return
    highlight(items.find(item => item.value === value) ?? items[0])
    listRef.current?.focus({ preventScroll: true })
    // Only on open: re-running on every `items` identity change would steal
    // focus back from a user who tabbed away.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listVisible])

  // A trigger that swallows the cloned props leaves this ref null. Nothing else
  // reports it: the click handler simply never fires and the menu looks inert.
  useEffect(() => {
    if (!import.meta.env.DEV) return
    if (open && !triggerRef.current) {
      console.warn(
        '[Dropdown] The trigger did not forward its ref. If it is a custom component, '
        + 'wrap it in forwardRef and spread the remaining props onto its DOM node — '
        + 'otherwise this dropdown cannot be opened or positioned.',
      )
    }
  }, [open])

  useEffect(() => {
    if (!open || !activeItem) return
    if (activeIndex < 0) {
      // Its return alone is not fresh navigation.
      setActiveItem(undefined)
      return
    }
    if (pointerNavigation.current) return
    const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')
    // Optional call: scrollIntoView's options argument is not universally
    // supported, and jsdom omits the method entirely.
    options?.[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeItem, activeIndex])

  const step = (delta: number) => {
    const enabled = items.filter(item => !item.disabled)
    if (enabled.length === 0) return
    const current = enabled.findIndex(item => item.value === activeItem?.value)
    const start = current < 0 && delta < 0 ? 0 : current
    highlight(enabled[(start + delta + enabled.length) % enabled.length])
  }

  const typeAhead = (key: string) => {
    const time = performance.now()
    const previous = time - search.current.time < 650 ? search.current.prefix : ''
    const letter = key.toLocaleLowerCase()
    const find = (prefix: string) => {
      const start = Math.max(0, activeIndex + (prefix.length === 1 ? 1 : 0))
      const ordered = [...items.slice(start), ...items.slice(0, start)]
      return ordered.find(item => !item.disabled && item.label.trimStart().toLocaleLowerCase().startsWith(prefix))
    }
    const combined = previous + letter
    const match = find(combined)
    const next = match ?? find(letter)
    search.current = { prefix: match ? combined : next ? letter : '', time }
    if (next) highlight(next)
  }

  const select = (item: DropdownItem<T> | undefined) => {
    if (triggerDisabled()) {
      close()
      return
    }
    if (!listVisible || !item || item.disabled) return
    onChange(item.value)
    close()
  }

  const handleTriggerKeyDown = (event: React.KeyboardEvent) => {
    if (isImeComposing(event.nativeEvent)) {
      event.stopPropagation()
      return
    }
    if (triggerDisabled()) return
    if (event.key === 'Tab' && open) close()
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      show()
      return
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      close()
    }
  }

  const handleListKeyDown = (event: React.KeyboardEvent) => {
    if (isImeComposing(event.nativeEvent)) {
      // The surrounding dialog must leave the IME's Escape alone too.
      event.stopPropagation()
      return
    }
    if (event.key.length !== 1) search.current.prefix = ''
    switch (event.key) {
      case 'Tab':
        // Continue the browser tab order from the trigger, not the body portal.
        close()
        break
      case 'ArrowDown':
        event.preventDefault()
        step(1)
        break
      case 'ArrowUp':
        event.preventDefault()
        step(-1)
        break
      case 'Home':
      case 'End': {
        event.preventDefault()
        const choices = skipDisabledOnHomeEnd ? items.filter(item => !item.disabled) : items
        highlight(event.key === 'Home' ? choices[0] : choices[choices.length - 1])
        break
      }
      case 'Enter':
      case ' ':
        event.preventDefault()
        select(items[activeIndex])
        break
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          typeAhead(event.key)
        }
        break
    }
  }

  // Put the listbox controls on the original button to keep a single tab stop.
  const triggerNode = useRender({
    ref: triggerRef,
    render: isValidElement(trigger) ? trigger : (
      <div
        role="button"
        tabIndex={0}
        aria-label={label}
        className="cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
      >
        {trigger}
      </div>
    ),
    props: {
      'aria-expanded': open,
      'aria-haspopup': 'listbox',
      'aria-controls': open ? listId : undefined,
      onClick: () => {
        if (open) close()
        else show()
      },
      onKeyDown: handleTriggerKeyDown,
    },
  })

  const menuPlacement = inlineTop ? side : placement
  const menuStyle: CSSProperties = portal
    ? {
      ...anchored.style,
      width: width === '100%' ? popup?.anchorWidth : width,
      maxWidth: 'calc(100vw - 16px)',
      maxHeight: maxHeight == null ? anchored.style.maxHeight
        : anchored.style.maxHeight == null ? maxHeight
        : `min(${typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight}, ${anchored.style.maxHeight}px)`,
    }
    : { width, maxHeight: inlineTop && room != null ? Math.min(maxHeight, room) : maxHeight }
  const menu = open ? (
    <div
      ref={inlineTop ? setInlineListRef : listRef}
      id={listId}
      role="listbox"
      aria-label={label}
      aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
      tabIndex={-1}
      onKeyDown={handleListKeyDown}
      className={cx(
        'choice-menu z-[var(--z-dropdown)] focus:outline-none',
        items.length <= 6 && !items.some(item => item.description) && 'glass-panel',
        portal || maxHeight ? 'overflow-y-auto' : 'overflow-hidden',
        !portal && (align === 'right' ? 'right-0' : 'left-0'),
        portal ? 'animate-overlay-in' : 'absolute',
        !portal && (menuPlacement === 'top' ? 'bottom-full mb-1 animate-overlay-in-bottom' : 'top-full mt-1 animate-overlay-in-top'),
      )}
      style={menuStyle}
    >
      {items.map((item, index) => (
        <div
          key={item.value}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={item.value === value}
          aria-disabled={item.disabled || undefined}
          data-active={index === activeIndex || undefined}
          onClick={() => select(item)}
          onPointerDown={event => {
            if (event.isPrimary && event.button === 0) highlight(item, true)
          }}
          onPointerMove={event => {
            if (event.pointerType !== 'touch' && index !== activeIndex) highlight(item, true)
          }}
          className={cx(
            'choice-row w-full text-left',
            item.description && 'choice-row-detailed',
          )}
        >
          {item.icon && (
            <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-[var(--color-text-secondary)]">
              {item.icon}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="font-medium">{item.label}</div>
            {item.description && (
              <div className="mt-0.5 text-xs font-normal text-[var(--color-text-secondary)]">{item.description}</div>
            )}
          </div>
          {item.value === value && (
            <Check size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-on-brand-soft)]" />
          )}
        </div>
      ))}
    </div>
  ) : null

  return (
    <div ref={containerRef} className={cx('relative', className || 'inline-block')}>
      {triggerNode}
      {portal && menu && popup ? createPortal(menu, popup.host) : menu}
    </div>
  )
}
