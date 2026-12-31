import { Fragment, useEffect, useRef, useState } from 'react'

import { TextArea } from '@/components/ui/TextArea'
import { Switch } from '@/components/ui/Switch'
import { SettingsBlock, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsSection } from '@/components/settings/SettingsSection'
import { useTranslation } from '@/i18n'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { isTouchH5Document } from '@/lib/touchH5'
import { useSettingsStore } from '@/stores/settingsStore'
import { normalizeLocalRedactionSettings } from '../../../../src/shared/localRedactionSettings'
import { canOpenPhoneSettingsTab } from '../SettingsCatalog'
import { DataMigrationSettings } from './DataMigrationSettings'
import { useSettingsConnection } from './RuntimeBehaviorSettings'
import { SessionRetentionSettings } from './SessionRetentionSettings'

export function DataSettings() {
  const t = useTranslation()
  const { connection, owner } = useSettingsConnection()
  const {
    appMode,
    appModeRequiresRestart,
    fetchAppMode,
  } = useSettingsStore()
  const pageRef = useRef<HTMLDivElement>(null)

  const activeConfigDir = appMode.activeConfigDir ?? (appMode.mode === 'portable' ? appMode.portableDir : null)
  const isEnvironmentConfigDir = appMode.configDirSource === 'environment'
  const workspace = getPhoneWorkspace()
  const isDesktop = !workspace && isDesktopRuntime()

  useEffect(() => {
    if (!isDesktop) return
    void fetchAppMode()
  }, [fetchAppMode, isDesktop])

  useEffect(() => {
    // An in-pane shortcut unmounts its focused trigger; rail navigation keeps focus.
    if (document.activeElement === document.body) pageRef.current?.focus({ preventScroll: true })
  }, [])

  if (workspace && !canOpenPhoneSettingsTab('data', workspace)) return null

  return (
    <div ref={pageRef} role="region" aria-labelledby="data-settings-title" tabIndex={-1} className="w-full min-w-0">
      <SettingsPageHeader titleId="data-settings-title" title={t('settings.tab.data')} />

      {isDesktop && (
        <SettingsSection title={t('settings.general.storageTitle')}>
          <SettingsGroup>
            {activeConfigDir && (
              <SettingsRow
                title={t('settings.general.storageActiveDir')}
                description={<span className="break-all font-mono">{activeConfigDir}</span>}
              />
            )}
            {appModeRequiresRestart && (
              <p className="bg-[var(--color-warning-container)] px-4 py-3 text-xs text-[var(--color-on-warning-container)]">
                {t('settings.general.storageRestartHint')}
              </p>
            )}
            <DataMigrationSettings environmentControlled={isEnvironmentConfigDir} disabled={appModeRequiresRestart} />
          </SettingsGroup>
        </SettingsSection>
      )}

      <Fragment key={connection}>
        {!workspace && !isTouchH5Document() && <SessionRetentionSettings owner={owner} />}
        <LocalRedactionSettings owner={owner} phone={!!workspace} />
      </Fragment>
    </div>
  )
}

type RedactionSwitch = 'enabled' | 'personalInfo'

function LocalRedactionSettings({ owner, phone }: { owner: AbortSignal; phone: boolean }) {
  const translate = useTranslation()
  const enabledLabel = translate('settings.general.localRedactionEnabled')
  const localRedaction = useSettingsStore(state => state.localRedaction)
  const setLocalRedaction = useSettingsStore(state => state.setLocalRedaction)
  const [wordDraft, setWordDraft] = useState<string>()
  const [wordError, setWordError] = useState<string>()
  const [saveError, setSaveError] = useState<{ field: RedactionSwitch; message: string }>()
  const revision = useRef(0)

  async function save(settings: typeof localRedaction, source: RedactionSwitch | { words: string }) {
    if (owner.aborted) return
    const version = ++revision.current
    setSaveError(undefined)
    if (typeof source !== 'string') setWordError(undefined)
    try {
      await setLocalRedaction(normalizeLocalRedactionSettings(settings))
    } catch (error) {
      if (owner.aborted || version !== revision.current) return
      const message = phone ? translate('publicAccess.genericError') : error instanceof Error ? error.message : String(error)
      if (typeof source === 'string') {
        setSaveError({ field: source, message })
      } else {
        setWordDraft(source.words)
        setWordError(message)
      }
    }
  }

  // If both writes roll back, only the main switch remains to describe the failure.
  const describePersonalInfo = localRedaction.enabled && saveError?.field === 'personalInfo'
  const feedback = saveError && (
    <span role="alert" className="block text-[var(--color-error)]">{saveError.message}</span>
  )
  return (
    <SettingsSection
      title={translate('settings.general.localRedactionTitle')}
      description={translate('settings.general.localRedactionDescription')}
    >
      <SettingsGroup>
        <SettingsBlock>
          <div data-setting-title={enabledLabel}>
            <Switch
              className={phone ? 'min-h-11' : undefined}
              label={enabledLabel}
              description={<>{translate('settings.general.localRedactionEnabledHint')} {!describePersonalInfo && feedback}</>}
              checked={localRedaction.enabled}
              onChange={enabled => void save({ ...localRedaction, enabled }, 'enabled')}
            />
          </div>
        </SettingsBlock>
        {localRedaction.enabled && (
          <>
            <SettingsBlock>
              <Switch
                className={phone ? 'min-h-11' : undefined}
                label={translate('settings.general.localRedactionPersonalInfo')}
                description={describePersonalInfo && feedback}
                checked={localRedaction.personalInfo}
                onChange={personalInfo => void save({ ...localRedaction, personalInfo }, 'personalInfo')}
              />
            </SettingsBlock>
            <SettingsBlock>
              <TextArea
                label={translate('settings.general.localRedactionCustomWords')}
                rows={3}
                value={wordDraft ?? localRedaction.customWords.join('\n')}
                onChange={event => {
                  const words = event.currentTarget.value
                  setWordDraft(words)
                  void save({ ...localRedaction, customWords: words.split(/\r?\n/) }, { words })
                }}
                onBlur={() => {
                  if (!wordError) setWordDraft(undefined)
                }}
                hint={translate('settings.general.localRedactionCustomWordsHint')}
                error={wordError}
              />
            </SettingsBlock>
          </>
        )}
      </SettingsGroup>
    </SettingsSection>
  )
}
