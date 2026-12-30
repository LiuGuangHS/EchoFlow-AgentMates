import { type ReactNode, type SelectHTMLAttributes } from 'react'

import { Field } from './Field'
import { cx } from '@/lib/cx'
import { FIELD_BASE_CLASSES, FIELD_SIZE_CLASSES, fieldStateClasses, type FieldSize } from './Input'

export type SelectOption<T extends string = string> = {
  value: T
  label: string
  disabled?: boolean
}

export type SelectFieldProps<T extends string = string> =
  Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size' | 'onChange' | 'value' | 'children'> & {
    label: string
    labelHidden?: boolean
    options: ReadonlyArray<SelectOption<T>>
    value: T
    onChange: (value: T) => void
    hint?: ReactNode
    error?: string
    size?: FieldSize
    containerClassName?: string
  }

export function SelectField<T extends string = string>({
  label,
  labelHidden = false,
  options,
  value,
  onChange,
  hint,
  error,
  size = 'lg',
  className,
  containerClassName,
  id,
  'aria-describedby': describedBy,
  disabled,
  required,
  onKeyDown,
  onMouseDown,
  onClick,
  ...props
}: SelectFieldProps<T>) {
  const pending = props['aria-disabled'] === true || props['aria-disabled'] === 'true'
  return (
    <Field
      id={id}
      label={labelHidden ? undefined : label}
      required={required}
      className={containerClassName}
      describedBy={describedBy}
      hint={hint}
      error={error}
    >
      {(control) => (
        <select
          {...control}
          value={value}
          disabled={disabled}
          required={required}
          aria-label={labelHidden ? label : undefined}
          aria-invalid={error ? true : undefined}
          onMouseDown={event => {
            if (pending) event.preventDefault()
            else onMouseDown?.(event)
          }}
          onClick={event => {
            if (pending) event.preventDefault()
            else onClick?.(event)
          }}
          onKeyDown={event => {
            if (pending && event.key !== 'Tab' && event.key !== 'Escape' && !event.ctrlKey && !event.metaKey) {
              event.preventDefault()
              return
            }
            if (event.target instanceof HTMLOptionElement && event.key === 'Escape') event.stopPropagation()
            onKeyDown?.(event)
          }}
          onChange={event => {
            if (!pending && !disabled) onChange(event.currentTarget.value as T)
          }}
          className={cx(FIELD_BASE_CLASSES, FIELD_SIZE_CLASSES[size], fieldStateClasses(!!error), 'choice-select cursor-pointer', className)}
          {...props}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled} className="choice-row">
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  )
}
