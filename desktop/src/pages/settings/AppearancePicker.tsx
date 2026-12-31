import { Check } from 'lucide-react'
import { SettingsBlock, SettingsSwitchRow } from '@/components/settings/SettingsSection'
import { useTheme } from '@/features/theme/useTheme'
import { useTranslation } from '@/i18n'
import { cx } from '@/lib/cx'
import { useUIStore } from '@/stores/uiStore'
import { paletteOptions } from '@/theme/paletteOptions'
import { DARK_THEME_MODES, LIGHT_THEME_MODES, THEME_MODES, type ThemeMode } from '@/types/settings'

function PaletteSample({ mode }: { mode: ThemeMode }) {
  return (
    <span
      aria-hidden="true"
      data-theme={mode}
      className="grid h-14 w-full grid-cols-[26%_1fr] overflow-hidden rounded-[var(--radius-sm)] border border-[var(--cc-bd2)] bg-[var(--cc-bg)] transition-shadow group-hover:border-[var(--color-border-strong)] group-aria-pressed:ring-2 group-aria-pressed:ring-[var(--color-brand)]"
    >
      <span className="flex flex-col gap-1 bg-[var(--cc-s0)] px-[15%] pt-2">
        <span className="h-0.5 rounded-full bg-[var(--cc-bd2)]" />
        <span className="h-0.5 w-2/3 rounded-full bg-[var(--cc-bd)]" />
        <span className="h-0.5 w-4/5 rounded-full bg-[var(--cc-bd)]" />
      </span>
      <span className="flex min-w-0 flex-col gap-1 px-[10%] py-1.5">
        <span className="h-1.5 w-2/5 self-end rounded-full bg-[var(--cc-s1)]" />
        <span className="h-0.5 w-3/5 rounded-full bg-[var(--cc-t3)]" />
        <span className="h-0.5 w-4/5 rounded-full bg-[var(--cc-bd2)]" />
        <span className="mt-auto flex h-2.5 items-center justify-end rounded-full border border-[var(--cc-bd2)] pr-0.5">
          <span className="size-1.5 rounded-full bg-[var(--cc-ac)]" />
        </span>
      </span>
    </span>
  )
}

export function AppearancePicker() {
  const translate = useTranslation()
  const { theme, custom, pending, setTheme, setFollowSystemTheme } = useTheme()
  const follow = useUIStore(state => state.followSystemTheme)
  const light = useUIStore(state => state.lightTheme)
  const dark = useUIStore(state => state.darkTheme)
  const groups = follow ? [
    { modes: LIGHT_THEME_MODES, current: light, title: translate('settings.general.appearance.lightThemeLabel') },
    { modes: DARK_THEME_MODES, current: dark, title: translate('settings.general.appearance.darkThemeLabel') },
  ] : [
    { modes: THEME_MODES, current: theme, title: translate('settings.general.appearanceTitle') },
  ]

  return (
    <>
      <SettingsBlock className="@container/palettes">
        <div className={cx('grid gap-3', follow && 'max-w-[900px] @2xl/palettes:grid-cols-[2fr_1fr] @2xl/palettes:gap-5')}>
          {groups.map(({ modes, current, title }) => (
            <div key={modes[0]} role="group" aria-label={title} className="min-w-0">
              {follow && <p className="mb-2 text-xs text-[var(--color-text-tertiary)]">{title}</p>}
              <div className={cx(
                'grid max-w-[600px] gap-2.5 @max-[8rem]/palettes:grid-cols-1',
                follow ? 'grid-cols-4 @max-sm/palettes:grid-cols-2' : 'grid-cols-3 @max-xs/palettes:grid-cols-2',
                modes === DARK_THEME_MODES && '@2xl/palettes:grid-cols-2',
              )}>
                {paletteOptions(translate, modes).map(({ value, label }) => {
                  const selected = !custom && current === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      disabled={pending}
                      onClick={() => void setTheme(value)}
                      className="group flex min-w-0 flex-col items-center gap-1.5 rounded-[var(--radius-sm)] text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-border-focus)] disabled:opacity-50 aria-pressed:font-medium aria-pressed:text-[var(--color-text-primary)]"
                    >
                      <PaletteSample mode={value} />
                      <span className="flex max-w-full items-center justify-center gap-1 [overflow-wrap:anywhere]">
                        {selected && <Check aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-brand)]" />}
                        {label}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      </SettingsBlock>
      <SettingsSwitchRow
        title={translate('settings.general.appearance.followSystem')}
        description={translate('settings.general.appearance.followSystemHint')}
        checked={follow}
        disabled={pending}
        onChange={setFollowSystemTheme}
      />
    </>
  )
}
