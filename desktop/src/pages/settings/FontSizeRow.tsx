import { useId } from 'react'
import { SettingsRange } from '@/components/settings/SettingsRange'
import { SettingsRow } from '@/components/settings/SettingsSection'
import { useTranslation } from '@/i18n'

type Props = {
  title: string
  description?: string
  value: number
  min: number
  max: number
  disabled?: boolean
  onChange: (value: number) => void
}

export function FontSizeRow({ title, description, value, min, max, disabled, onChange }: Props) {
  const id = useId()
  const translate = useTranslation()
  const valueText = translate('common.pixelSize', { size: value })
  return (
    <SettingsRow title={title} htmlFor={id} description={description}>
      <div className="flex min-w-0 items-center gap-2.5">
        <SettingsRange
          id={id}
          min={min}
          max={max}
          value={value}
          valueText={valueText}
          disabled={disabled}
          onChange={onChange}
          className="w-[150px]"
        />
        <output htmlFor={id} className="min-w-[38px] shrink-0 font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
          {valueText}
        </output>
      </div>
    </SettingsRow>
  )
}
