import { useId } from 'react'
import { useTranslation } from '../../i18n'

type Props = {
  touch: boolean
  selected: number[]
  onChange: (days: number[]) => void
}

// Display order: Mon(1) → Sun(0), matching Chinese convention
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

const DAY_KEYS = [
  'newTask.daySun',
  'newTask.dayMon',
  'newTask.dayTue',
  'newTask.dayWed',
  'newTask.dayThu',
  'newTask.dayFri',
  'newTask.daySat',
] as const

export function DayOfWeekPicker({ selected, onChange, touch }: Props) {
  const t = useTranslation()
  const errorId = useId()

  const toggle = (day: number) => {
    if (selected.includes(day)) {
      // Don't allow deselecting the last day
      if (selected.length <= 1) return
      onChange(selected.filter((d) => d !== day))
    } else {
      onChange([...selected, day])
    }
  }

  return (
    <div
      role="group"
      aria-label={t('newTask.specificDays')}
      aria-describedby={selected.length ? undefined : errorId}
      className={touch ? 'grid w-fit grid-cols-4 gap-1 min-[352px]:flex min-[352px]:flex-wrap min-[352px]:gap-0.5' : 'flex flex-wrap gap-1.5'}
    >
      {DAY_ORDER.map((day) => {
        const isActive = selected.includes(day)
        return (
          <button
            key={day}
            type="button"
            onClick={() => toggle(day)}
            aria-pressed={isActive}
            className={`
              ${touch ? 'size-11' : 'size-8'} shrink-0 cursor-pointer rounded-full border text-xs font-medium
              transition-[background-color,color,border-color] duration-150 ease-out
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]
              focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)]
              ${isActive
                // The ink fill of `SegmentedControl`'s picked chip, so "on"
                // reads the same here as in every other chip row. The old
                // terracotta wash made a selected weekday look like the brand
                // action.
                ? 'border-[var(--color-btn-primary-bg)] bg-[var(--color-btn-primary-bg)] text-[var(--color-btn-primary-fg)]'
                : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-outline)] hover:text-[var(--color-text-primary)]'
              }
            `}
          >
            {t(DAY_KEYS[day]!)}
          </button>
        )
      })}
      {selected.length === 0 && (
        <p id={errorId} role="alert" className="col-span-full w-full rounded-[var(--radius-sm)] bg-[var(--color-error-container)] px-2 py-1 text-[13px] text-[var(--color-on-error-container)]">
          {t('newTask.dayRequired')}
        </p>
      )}
    </div>
  )
}
