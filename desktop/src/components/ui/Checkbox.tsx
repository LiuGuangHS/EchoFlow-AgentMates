import type { InputHTMLAttributes, ReactNode } from 'react'
import { useId, useLayoutEffect, useRef } from 'react'

import { cx } from '@/lib/cx'

export type CheckboxProps =
  Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size' | 'children'> & {
    /** Visible label. Pass `labelHidden` when the surrounding row already says it. */
    label: ReactNode
    labelHidden?: boolean
    description?: ReactNode
    /** Renders the mixed state. Has to be set on the DOM node, not as an attribute. */
    indeterminate?: boolean
    size?: 'sm' | 'md'
    containerClassName?: string
  }

const BOX_SIZE = { sm: 'h-3.5 w-3.5', md: 'h-4 w-4' } as const

export function Checkbox({
  label,
  labelHidden = false,
  description,
  indeterminate = false,
  size = 'md',
  disabled,
  className,
  containerClassName,
  'aria-describedby': describedBy,
  ...props
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const labelId = useId()
  const descriptionId = useId()

  useLayoutEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate
  }, [indeterminate])

  return (
    <label
      className={cx(
        'flex items-start gap-2',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        containerClassName,
      )}
    >
      <input
        ref={inputRef}
        type="checkbox"
        disabled={disabled}
        // Named by the label span rather than by the wrapping <label>: the
        // wrapper also contains `description`, and an implicit label would fold
        // that into the accessible name.
        aria-label={labelHidden && typeof label === 'string' ? label : undefined}
        aria-labelledby={labelHidden || props['aria-label'] ? undefined : labelId}
        aria-describedby={[describedBy, description && descriptionId].filter(Boolean).join(' ') || undefined}
        className={cx(
          'workbench-check mt-0.5 shrink-0 rounded-[var(--radius-xs)] border-[var(--color-border-strong)]',
          'accent-[var(--color-brand)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]',
          disabled && 'cursor-not-allowed',
          BOX_SIZE[size],
          className,
        )}
        {...props}
      />
      {(!labelHidden || description) && (
        <span className={labelHidden ? 'sr-only' : 'min-w-0'}>
          {!labelHidden && <span id={labelId} className="block text-sm text-[var(--color-text-primary)]">{label}</span>}
          {description && (
            <span id={descriptionId} className="mt-0.5 block text-xs text-[var(--color-text-secondary)] [word-break:normal] [overflow-wrap:anywhere]">
              {description}
            </span>
          )}
        </span>
      )}
    </label>
  )
}
