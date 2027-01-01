import { useId, useState } from 'react'
import { useTranslation, type Locale } from '@/i18n'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTheme } from '@/features/theme/useTheme'
import { paletteOptions } from '@/theme/paletteOptions'
import { WorkbenchSettings } from './WorkbenchSettings'
import { ThemeSettings } from './ThemeSettings'
import { settingsApi } from '@/api/settings'
import { connectionSignal } from '@/api/connectionLifetime'
import { SettingsGroup, SettingsRow, SettingsSection, SettingsSwitchRow } from '@/components/settings/SettingsSection'
import { SelectField, type SelectFieldProps } from '@/components/ui/SelectField'
import type { ChatSendBehavior, ThemeMode, UserSettings, EffortLevel } from '@/types/settings'
import { SettingsHelpTopic } from './SettingsHelpTopic'

function PreferenceSelect<Value extends string>({
  label, inline = false, ...field
}: Omit<SelectFieldProps<Value>, 'labelHidden' | 'size' | 'id'> & { inline?: boolean }) {
  const fieldId = useId()
  return (
    <SettingsRow title={label} htmlFor={fieldId} layout={inline ? 'inline' : 'responsive'}>
      <SelectField<Value>
        {...field}
        id={fieldId}
        label={label}
        labelHidden
        size="md"
        containerClassName={inline ? 'w-[min(42vw,11rem)]' : 'w-full sm:w-[220px]'}
      />
    </SettingsRow>
  )
}

export function H5GeneralSettings() {
  const t = useTranslation()
  const settings = useSettingsStore()
  const { theme, custom, customName, pending: themePending, setTheme } = useTheme()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const save = async (patch: Partial<UserSettings>) => {
    setBusy(true)
    setFailed(false)
    try {
      await settingsApi.updateUser(patch)
      await settings.fetchAll()
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const effort = async (level: EffortLevel) => {
    setBusy(true)
    setFailed(false)
    const owner = connectionSignal()
    try {
      await settings.setEffort(level, settings.modelCatalogProviderId, settings.modelCatalogRevision)
      if (!owner.aborted && useSettingsStore.getState().effortLevel !== level) setFailed(true)
    } catch {
      if (!owner.aborted) setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const languages: { value: Locale, label: string }[] = [
    { value: 'en', label: 'English' }, { value: 'zh', label: '简体中文' }, { value: 'zh-TW', label: '繁體中文' }, { value: 'jp', label: '日本語' }, { value: 'kr', label: '한국어' },
  ]
  const themes = paletteOptions(t)
  const effortLabels = {
    low: t('settings.general.effort.low'), medium: t('settings.general.effort.medium'), high: t('settings.general.effort.high'),
    xhigh: t('settings.general.effort.xhigh'), max: t('settings.general.effort.max'),
  }
  const levels: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
  const supported = settings.currentModel?.supportedReasoningEfforts
  const effortOptions = !settings.currentModel ? [] : levels.filter((value) => supported ? supported.includes(value) : value !== 'xhigh')
  const displayedEffort = settings.pendingEffortLevel ?? settings.effortLevel
  const selectedEffort = effortOptions.includes(displayedEffort) ? displayedEffort : effortOptions[0] ?? displayedEffort
  const responseLanguages = [{ value: '', label: t('settings.general.responseLangDefault') },
    { value: 'english', label: 'English' }, { value: 'chinese', label: '中文' }, { value: 'japanese', label: '日本語' }, { value: 'korean', label: '한국어' }]
  if (settings.responseLanguage && !responseLanguages.some((item) => item.value === settings.responseLanguage)) responseLanguages.push({ value: settings.responseLanguage, label: settings.responseLanguage })
  const styles = [{ value: 'default', label: t('settings.general.outputStyleBuiltin.default.label') },
    { value: 'Explanatory', label: t('settings.general.outputStyleBuiltin.explanatory.label') }, { value: 'Learning', label: t('settings.general.outputStyleBuiltin.learning.label') }]
  if (settings.outputStyle && !styles.some((item) => item.value === settings.outputStyle)) styles.push({ value: settings.outputStyle, label: settings.outputStyle })
  return <div className="w-full min-w-0">
    {failed && <p role="alert" className="mb-4 text-[13px] text-[var(--color-error)]">{t('publicAccess.genericError')}</p>}
    <SettingsSection title={t('settings.general.appearanceTitle')} description={t('h5Settings.browserOnly')}>
      <SettingsGroup>
        <PreferenceSelect<ThemeMode | ''>
          label={t('settings.general.appearanceTitle')}
          inline={!custom}
          value={custom ? '' : theme}
          disabled={themePending}
          options={custom ? [{
            value: '', label: [t('settings.themes.title'), customName].filter(Boolean).join(' · '), disabled: true,
          }, ...themes] : themes}
          onChange={value => { if (value) void setTheme(value, false) }}
        />
        <WorkbenchSettings mobile />
        <PreferenceSelect<Locale>
          label={t('settings.general.languageTitle')}
          inline
          value={settings.locale}
          options={languages}
          onChange={settings.setLocale}
        />
      </SettingsGroup>
    </SettingsSection>
    <ThemeSettings embedded />
    <SettingsSection title={t('h5Settings.agentPreferences')} description={t('h5Settings.agentPreferencesHint')}>
      <SettingsGroup>
        <PreferenceSelect
          label={t('settings.general.responseLangTitle')}
          disabled={busy}
          value={settings.responseLanguage}
          options={responseLanguages}
          onChange={language => void save({ language })}
        />
        <PreferenceSelect
          label={t('settings.general.outputStyleTitle')}
          disabled={busy}
          value={settings.outputStyle || 'default'}
          options={styles}
          onChange={outputStyle => void save({ outputStyle })}
        />
        <PreferenceSelect<EffortLevel>
          label={t('h5Settings.effort')}
          inline
          disabled={busy || settings.modelSelectionPending || !effortOptions.length}
          value={selectedEffort}
          options={effortOptions.map(value => ({ value, label: effortLabels[value] }))}
          onChange={value => void effort(value)}
        />
        <PreferenceSelect<ChatSendBehavior>
          label={t('h5Settings.sendBehavior')}
          disabled={busy}
          value={settings.chatSendBehavior}
          options={[{ value: 'enter', label: t('h5Settings.enter') }, { value: 'modifierEnter', label: t('h5Settings.modifierEnter') }]}
          onChange={chatSendBehavior => void save({ chatSendBehavior })}
        />
        <SettingsSwitchRow disabled={busy} checked={settings.thinkingEnabled} title={t('settings.general.thinkingEnabled')} description={t('settings.general.thinkingDescription')} help={<SettingsHelpTopic topic="thinking" />} onChange={(alwaysThinkingEnabled) => void save({ alwaysThinkingEnabled })} />
        <SettingsSwitchRow disabled={busy} checked={settings.workflowKeywordTriggerEnabled} title={t('settings.general.workflowKeywordEnabled')} description={t('settings.general.workflowKeywordDescription')} help={<SettingsHelpTopic topic="ultracode" />} onChange={(workflowKeywordTriggerEnabled) => void save({ workflowKeywordTriggerEnabled })} />
      </SettingsGroup>
    </SettingsSection>
  </div>
}
