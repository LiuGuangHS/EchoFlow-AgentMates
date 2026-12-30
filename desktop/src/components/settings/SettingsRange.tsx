import type { CSSProperties, InputHTMLAttributes } from 'react'
import { cx } from '@/lib/cx'

type SettingsRangeProps = Pick<InputHTMLAttributes<HTMLInputElement>,
  'disabled' | 'onPointerDown' | 'onPointerUp' | 'onPointerCancel' | 'onBlur'
> & ({ id: string; label?: never } | { label: string; id?: never }) & {
  min: number
  max: number
  step?: number
  value: number
  valueText: string
  onChange: (value: number) => void
  preview?: 'idle' | 'dragging'
  className?: string
}

export function SettingsRange({
  id, label, min, max, step = 1, value, valueText, onChange, preview, className, ...input
}: SettingsRangeProps) {
  const fraction = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0
  return (
    <div
      className={cx('settings-zoom-control settings-zoom-range-wrap min-w-0', preview === 'dragging' && 'is-dragging', className)}
      style={{ '--settings-zoom-range-progress': `${Math.round(fraction * 1000) / 10}%` } as CSSProperties}
    >
      {preview && <div className="settings-zoom-preview" aria-hidden="true">{valueText}</div>}
      <input
        {...input}
        type="range"
        id={id}
        aria-label={label}
        aria-valuetext={valueText}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={event => onChange(event.currentTarget.valueAsNumber)}
        className="settings-zoom-range w-full accent-[var(--color-brand)]"
      />
    </div>
  )
}
