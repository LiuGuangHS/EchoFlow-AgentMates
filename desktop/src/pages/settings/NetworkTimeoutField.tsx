import { useId } from 'react'

import { SettingsRow } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { useTranslation } from '@/i18n'
import { cx } from '@/lib/cx'
import { isImeComposing } from '@/lib/ime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { NETWORK_TIMEOUT_MAX_SECONDS } from '@/stores/settingsStore'
import { NETWORK_TIMEOUT_MIN_SECONDS, type useNetworkDraft } from './useNetworkDraft'

type NetworkTimeoutFieldProps = {
  timeout: ReturnType<typeof useNetworkDraft>['timeout']
  disabled: boolean
  layout: 'row' | 'block'
}

export function NetworkTimeoutField({ timeout, disabled, layout }: NetworkTimeoutFieldProps) {
  const t = useTranslation()
  const id = useId()
  const row = layout === 'row'
  const phone = !!getPhoneWorkspace()
  const title = t('settings.general.networkTimeout')
  const hint = t('settings.general.networkTimeoutHint')
  const descriptionId = row && !timeout.error ? `${id}-help` : undefined
  const field = (
    <Input
      id={id}
      type="number"
      inputMode="numeric"
      min={NETWORK_TIMEOUT_MIN_SECONDS}
      max={NETWORK_TIMEOUT_MAX_SECONDS}
      step={1}
      value={timeout.input}
      disabled={disabled}
      onChange={event => timeout.change(event.currentTarget.value)}
      onKeyDown={event => {
        // Native arrows step by one, but start empty or invalid inputs at the boundary.
        if (!timeout.error || isImeComposing(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        timeout.step(event.key === 'ArrowUp' ? 1 : -1)
      }}
      size={phone ? 'xl' : row ? 'md' : 'lg'}
      containerClassName={row ? 'w-full sm:w-[268px]' : undefined}
      className="min-w-0 tabular-nums"
      aria-describedby={descriptionId}
      hint={row ? undefined : hint}
      error={timeout.error}
      unit={t('settings.general.networkTimeoutUnit')}
      actions={[-30, 30].map(delta => (
        <Button
          key={delta}
          type="button"
          variant="secondary"
          size={row ? 'base' : 'lg'}
          className={cx('shrink-0 tabular-nums', phone && 'min-h-11 w-11 px-0!')}
          disabled={disabled}
          aria-label={t(delta < 0 ? 'settings.general.networkTimeoutDecrease' : 'settings.general.networkTimeoutIncrease')}
          onKeyDown={event => {
            if (event.repeat && event.key === 'Enter') event.preventDefault()
          }}
          onClick={() => timeout.step(delta)}
        >
          {delta > 0 ? '+' : ''}{delta}
        </Button>
      ))}
    />
  )

  if (row) {
    return (
      <SettingsRow title={title} htmlFor={id} descriptionId={descriptionId} description={timeout.error ? undefined : hint}>
        {field}
      </SettingsRow>
    )
  }

  return (
    <div data-setting-title={title} className={phone ? undefined : 'mt-4'}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <label htmlFor={id} className="text-sm font-medium text-[var(--color-text-primary)]">{title}</label>
        {!disabled && (
          <span className="rounded-[var(--radius-md)] bg-[var(--color-surface)] px-2 py-1 text-xs font-medium text-[var(--color-text-secondary)]">
            {t('settings.general.networkTimeoutValue', { seconds: String(timeout.seconds) })}
          </span>
        )}
      </div>
      {field}
    </div>
  )
}
