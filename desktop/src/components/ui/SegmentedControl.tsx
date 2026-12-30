import { useId, type KeyboardEvent, type ReactNode } from 'react'

import { cx } from '@/lib/cx'

export type SegmentedItem<T extends string> = {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  /** Native tooltip, for icon-only segments. */
  title?: string
}

/** Bind a tablist to the panels mounted in this render, including any kept hidden. */
export function useSegmentedTabs(...mounted: (string | undefined)[]) {
  const prefix = useId()
  const tabId = (value: string) => `${prefix}-tab-${encodeURIComponent(value)}`
  const panelId = (value: string) => `${prefix}-panel-${encodeURIComponent(value)}`
  return {
    tabProps: (value: string) => ({
      id: tabId(value),
      'aria-controls': mounted.includes(value) ? panelId(value) : undefined,
    }),
    panelProps: (value: string) => ({
      role: 'tabpanel' as const,
      id: panelId(value),
      'aria-labelledby': tabId(value),
    }),
  }
}

export type SegmentedControlProps<T extends string> = {
  items: ReadonlyArray<SegmentedItem<T>>
  value: T
  onChange: (value: T) => void
  /** Required. Names the group for screen readers. */
  label: string
  /**
   * `radiogroup` for picking a value, `tablist` for switching views. The
   * distinction matters: a screen reader announces "tab 2 of 4" only for the
   * latter, and only a tablist implies associated panels.
   */
  as?: 'radiogroup' | 'tablist'
  /** Share the instance returned by useSegmentedTabs with the controlled panels. */
  tabs?: ReturnType<typeof useSegmentedTabs>
  /**
   * `chip` is a wrapping row of separate pill buttons rather than one framed
   * track — for option sets too long for a single line (the market's catalog
   * categories). It wraps instead of scrolling sideways: a hidden horizontal
   * overflow hides options from anyone who never thinks to scroll.
   */
  appearance?: 'solid' | 'raised' | 'underline' | 'chip'
  size?: 'sm' | 'md'
  /** `fill` stretches segments equally; `auto` sizes each to its content. */
  layout?: 'fill' | 'auto'
  className?: string
}

const SIZE_CLASSES = {
  sm: 'min-h-7 text-xs',
  md: 'min-h-8 text-sm',
} as const

const SEGMENT_PADDING = {
  sm: 'px-2.5 gap-1',
  md: 'px-3 gap-1.5',
} as const

/** Chips size themselves; the wrapping row has no single height to pin. */
const CHIP_SIZE_CLASSES = {
  sm: 'h-7 px-3 gap-1 text-xs',
  md: 'h-8 px-3.5 gap-1.5 text-[13px]',
} as const

/**
 * A row of mutually exclusive options.
 *
 * Collapses 10 implementations with 6 different active-state treatments
 * (gradient fill, flat fill, border plus tint, raised white, underline, plain
 * color shift) — five of which lived inside `pages/Settings.tsx` alone, where
 * two adjacent selectors had character-identical wrappers and different
 * active fills.
 *
 * Arrow keys move between segments, which none of the four `role="tab"` call
 * sites supported; none of them had a `role="tablist"` parent either, so the
 * roles announced nothing.
 */
export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  label,
  as = 'radiogroup',
  tabs,
  appearance = 'solid',
  size = 'md',
  layout = 'auto',
  className,
}: SegmentedControlProps<T>) {
  const standaloneTabs = useSegmentedTabs()
  const tabLinks = tabs ?? standaloneTabs
  const selectedItem = items.find(item => item.value === value && !item.disabled)
  const tabStop = selectedItem ?? items.find(item => !item.disabled)

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (as === 'tablist' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current === -1) return
    let next: number
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        next = (current + 1) % buttons.length
        break
      case 'ArrowUp':
      case 'ArrowLeft':
        next = (current + buttons.length - 1) % buttons.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = buttons.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    buttons[next]?.focus()
    buttons[next]?.click()
  }

  const isTabs = as === 'tablist'
  const isChip = appearance === 'chip'
  const wrap = layout === 'auto' && !isChip && appearance !== 'underline'

  return (
    <div
      role={as}
      aria-label={label}
      onKeyDown={handleKeyDown}
      className={cx(
        'workbench-segments min-w-0 max-w-full',
        isChip ? 'flex flex-wrap items-center gap-1.5' : 'inline-flex items-center',
        appearance === 'underline'
          ? 'gap-1 border-b border-[var(--color-border)]'
          : !isChip && 'segment-track gap-0.5 rounded-[var(--radius-md)] bg-[var(--color-surface-selected)] p-0.5 shadow-[var(--shadow-control-inset)]',
        layout === 'fill' && 'flex w-full',
        wrap && 'flex-wrap',
        !isChip && !wrap && SIZE_CLASSES[size],
        className,
      )}
    >
      {items.map((item) => {
        const selected = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role={isTabs ? 'tab' : 'radio'}
            {...(isTabs ? tabLinks.tabProps(item.value) : undefined)}
            aria-selected={isTabs ? selected : undefined}
            aria-checked={isTabs ? undefined : selected}
            // Roving tabindex: the group is one tab stop, arrows move within it.
            tabIndex={item === tabStop ? 0 : -1}
            disabled={item.disabled}
            title={item.title}
            onClick={() => onChange(item.value)}
            className={cx(
              'inline-flex min-w-0 max-w-full items-center justify-center font-medium [overflow-wrap:anywhere] [&>svg]:shrink-0',
              'transition-[background-color,color,box-shadow] duration-150 motion-reduce:transition-none cursor-pointer',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]',
              'disabled:cursor-not-allowed disabled:opacity-50',
              isChip ? CHIP_SIZE_CLASSES[size] : SEGMENT_PADDING[size],
              !isChip && (size === 'sm' ? 'min-h-6 text-xs' : 'min-h-7 text-sm'),
              layout === 'fill' && 'flex-1',
              isChip
                ? cx(
                  'rounded-full border',
                  // The ink fill of the primary button, so the picked chip
                  // reads as the same "on" state as the page's main action.
                  selected
                    ? 'border-[var(--color-btn-primary-bg)] bg-[var(--color-btn-primary-bg)] text-[var(--color-btn-primary-fg)]'
                    : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-text-primary)]',
                )
                : appearance === 'underline'
                ? cx(
                  'self-stretch rounded-none border-b-2 -mb-px',
                  selected
                    ? 'border-[var(--color-brand)] text-[var(--color-brand)]'
                    : 'border-transparent text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]',
                )
                : cx(
                  'rounded-[var(--radius-sm)]',
                  // `solid` and `raised` now share the lifted segment: a
                  // terracotta-filled segment competed with the send key for
                  // "the one brand-colored thing on screen".
                  selected
                    ? 'bg-[var(--color-surface)] text-[var(--color-text-primary)] shadow-[var(--shadow-segment)]'
                    : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-container-low)] hover:text-[var(--color-text-primary)]',
                ),
            )}
          >
            {item.icon}
            {item.label}
          </button>
        )
      })}
    </div>
  )
}
