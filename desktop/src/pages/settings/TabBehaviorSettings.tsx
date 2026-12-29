import { useId } from 'react'
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsSwitchRow,
} from '@/components/settings/SettingsSection'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { SESSION_TAB_LIMIT_OPTIONS, type SessionTabLimit } from '@/lib/tabBehavior'
import { useTabBehaviorStore } from '@/stores/tabBehaviorStore'

const UNLIMITED = 'unlimited'

export function TabBehaviorSettings() {
  const t = useTranslation()
  const errorId = useId()
  const limitId = useId()
  const behavior = useTabBehaviorStore((s) => s.behavior)
  const saveFailed = useTabBehaviorStore((s) => s.saveFailed)
  const setBehavior = useTabBehaviorStore((s) => s.setBehavior)

  return (
    <SettingsSection title={t('settings.tabs.title')} description={getPhoneWorkspace() ? undefined : t('settings.tabs.description')}>
      <SettingsGroup role="group" aria-label={t('settings.tabs.title')} aria-describedby={saveFailed ? errorId : undefined}>
        <SettingsRow
          title={t('settings.tabs.limit')}
          description={t('settings.tabs.limitHint')}
          htmlFor={limitId}
        >
          <SelectField
            id={limitId}
            label={t('settings.tabs.limit')}
            labelHidden
            size="md"
            className="w-auto min-w-[120px]"
            value={behavior.sessionTabLimit === null ? UNLIMITED : String(behavior.sessionTabLimit)}
            options={[
              { value: UNLIMITED, label: t('settings.tabs.limitUnlimited') },
              ...SESSION_TAB_LIMIT_OPTIONS.map((count) => ({
                value: String(count),
                label: t('settings.tabs.limitCount', { count }),
              })),
            ]}
            onChange={(value) => setBehavior({
              sessionTabLimit: value === UNLIMITED ? null : Number(value) as SessionTabLimit,
            })}
          />
        </SettingsRow>
        <SettingsSwitchRow
          title={t('settings.tabs.restoreOnLaunch')}
          description={behavior.restoreOnLaunch
            ? t('settings.tabs.restoreOnLaunchHintOn')
            : t('settings.tabs.restoreOnLaunchHintOff')}
          checked={behavior.restoreOnLaunch}
          onChange={(restoreOnLaunch) => setBehavior({ restoreOnLaunch })}
        />
      </SettingsGroup>
      {saveFailed && <p id={errorId} role="alert" className="mt-2 text-xs text-[var(--color-error)]">{t('settings.tabs.saveFailed')}</p>}
    </SettingsSection>
  )
}
