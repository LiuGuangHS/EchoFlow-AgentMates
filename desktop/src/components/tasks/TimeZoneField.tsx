import { Autocomplete } from '@base-ui/react/autocomplete'
import { Check, ChevronDown } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { Field } from '@/components/ui/Field'
import { IconButton } from '@/components/ui/IconButton'
import { FIELD_BASE_CLASSES, FIELD_SIZE_CLASSES, fieldStateClasses } from '@/components/ui/Input'
import { useTranslation } from '@/i18n'
import { cx } from '@/lib/cx'
import { isImeComposing, pickerInputHandlers } from '@/lib/ime'

const MAX_SUGGESTIONS = 40

function timeZones(): string[] {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  // Older WebViews can format zone IDs even when they cannot enumerate them.
  const intl = Intl as typeof Intl & { supportedValuesOf?(key: 'timeZone'): string[] }
  try {
    return [device, 'UTC', ...(intl.supportedValuesOf?.('timeZone') ?? [])]
  } catch {
    return [device, 'UTC']
  }
}

type Props = {
  value: string
  onChange: (value: string) => void
  valid: boolean
  disabled?: boolean
  touch?: boolean
  describedBy?: string
}

export function TimeZoneField({ value, onChange, valid, disabled, touch, describedBy }: Props) {
  const t = useTranslation()
  const portal = useRef<HTMLDivElement>(null)
  const [zones] = useState(timeZones)
  const [searching, setSearching] = useState(false)
  const query = searching ? value.trim().toLowerCase().replace(/\s+/g, '_') : ''
  const matches = useMemo(() => {
    // An existing alias may be valid but absent from the device's catalog.
    const items = new Set(valid ? [value, ...zones] : zones)
    return Array.from(items).filter(zone => !query || zone.toLowerCase().includes(query))
  }, [zones, query, valid, value])
  const invalid = !valid && !(query && matches.length)
  const chooseLabel = t('scheduledChat.chooseZone')

  return (
    <Field
      label={t('scheduledChat.zone')}
      describedBy={describedBy}
      error={invalid ? t('scheduledChat.invalidZone') : undefined}
    >
      {control => (
        <Autocomplete.Root
          value={value}
          items={matches}
          filter={null}
          limit={MAX_SUGGESTIONS}
          disabled={disabled}
          openOnInputClick
          autoHighlight
          onOpenChange={open => { if (!open) setSearching(false) }}
          onValueChange={(next, details) => {
            if (details.reason === 'escape-key') return
            setSearching(details.reason === 'input-change')
            onChange(next)
          }}
        >
          <Autocomplete.InputGroup ref={portal} className="relative">
            <Autocomplete.Input
              {...control}
              aria-invalid={invalid || undefined}
              spellCheck={false}
              autoCapitalize="none"
              placeholder={t('scheduledChat.zoneExample')}
              className={cx(
                FIELD_BASE_CLASSES, FIELD_SIZE_CLASSES[touch ? 'xl' : 'md'], fieldStateClasses(invalid),
                'forced-colors:focus:outline', touch ? 'pr-12' : 'pr-9',
              )}
              {...pickerInputHandlers({})}
              onKeyDown={event => {
                if (event.defaultPrevented || isImeComposing(event.nativeEvent)) {
                  event.preventBaseUIHandler()
                  event.stopPropagation()
                }
              }}
            />
            <Autocomplete.Trigger
              render={
                <IconButton
                  label={chooseLabel}
                  icon={<ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />}
                  size={touch ? '2xl' : 'sm'}
                  tone="secondary"
                  showTooltip={false}
                  className={cx('absolute inset-y-0 my-auto', touch ? 'right-0' : 'right-0.5')}
                />
              }
            />
          </Autocomplete.InputGroup>
          <Autocomplete.Portal container={portal}>
            <Autocomplete.Positioner positionMethod="fixed" sideOffset={4} className="z-[var(--z-dropdown)]">
              <Autocomplete.Popup className="flex max-h-[var(--available-height)] w-[var(--anchor-width)] max-w-[var(--available-width)] flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] text-[var(--color-text-primary)] shadow-[var(--shadow-dropdown)]">
                <Autocomplete.Empty className="px-3 text-[13px] not-empty:py-3">
                  {t('scheduledChat.zoneManual')}
                </Autocomplete.Empty>
                <Autocomplete.List
                  aria-label={chooseLabel}
                  className="min-h-0 max-h-64 overflow-y-auto overscroll-contain p-1 empty:p-0"
                >
                  {(zone: string) => (
                    <Autocomplete.Item
                      key={zone}
                      value={zone}
                      className={cx(
                        'flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[13px] outline-hidden',
                        'data-[highlighted]:bg-[var(--color-surface-hover)] forced-colors:data-[highlighted]:underline',
                        touch ? 'min-h-11' : 'min-h-8',
                      )}
                    >
                      <span className="min-w-0 wrap-anywhere">{zone}</span>
                      {zone === value && <Check size={14} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />}
                    </Autocomplete.Item>
                  )}
                </Autocomplete.List>
                {matches.length > MAX_SUGGESTIONS && (
                  <p className="shrink-0 border-t border-[var(--color-border)] px-3 py-2 text-xs text-[var(--color-text-secondary)]">
                    {t('scheduledChat.zoneMore')}
                  </p>
                )}
              </Autocomplete.Popup>
            </Autocomplete.Positioner>
          </Autocomplete.Portal>
        </Autocomplete.Root>
      )}
    </Field>
  )
}
