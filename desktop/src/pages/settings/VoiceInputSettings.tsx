import { useEffect, useState } from 'react'
import { isVoiceCaptureSupported } from '@/features/voiceInput/recorder'
import { getPhoneWorkspace, isPhoneWorkspaceMode, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { Button } from '@/components/ui/Button'
import { ErrorState } from '@/components/ui/ErrorState'
import { LoadingState } from '@/components/ui/LoadingState'
import {
  SettingsBlock,
  SettingsGroup,
  SettingsPageHeader,
  SettingsSection,
} from '@/components/settings/SettingsSection'
import { useTranslation } from '@/i18n'
import { selectActiveVoiceProvider, useVoiceInputStore } from '@/stores/voiceInputStore'
import { useSettingsConnection } from './RuntimeBehaviorSettings'
import { recorderErrorKey, useMicrophoneSelection } from './useMicrophoneSelection'
import { VoiceCorrectionSettings } from './VoiceCorrectionSettings'
import { VoiceModelList } from './VoiceModelList'
import { VoicePicker, VoiceSettingRow } from './VoiceSettingsControls'
import { VoiceShortcutSettings } from './VoiceShortcutSettings'
import { VoiceTranscriptionTest } from './VoiceTranscriptionTest'
import { VoiceVocabularySettings } from './VoiceVocabularySettings'

/** Upper bound for one settings test; the server limit can only lower it. */
const TEST_MAX_SECONDS = 30

/**
 * Settings → Voice input. Each section lives in its own file; this page only
 * loads the catalog and lays them out: recognition models, AI correction,
 * personal vocabulary, microphone, shortcut, transcription test.
 */
export function VoiceInputSettings() {
  const t = useTranslation()
  const { connection } = useSettingsConnection()
  const workspace = getPhoneWorkspace()
  const canUsePhoneVoice = workspace?.connected && workspace.voice && workspace.projectRoot === undefined
  if ((workspace || isPhoneWorkspaceMode()) && !canUsePhoneVoice) {
    return (
      <div className="w-full min-w-0 [&>*+*]:mt-7">
        <SettingsPageHeader title={t('settings.tab.voice')} />
        <ErrorState size="lg" title={t('voice.composer.error.unavailable')} />
      </div>
    )
  }

  // A new connection owns its own microphone prompts, dialogs, and recordings.
  return <VoiceSettingsPanel key={connection} workspace={workspace} />
}

function VoiceSettingsPanel({ workspace }: { workspace: PhoneWorkspace | null }) {
  const t = useTranslation()
  const paired = !!workspace
  const cachedCatalog = useVoiceInputStore(state => state.catalog)
  const storeError = useVoiceInputStore(state => state.error)
  const loadCatalog = useVoiceInputStore(state => state.loadCatalog)

  const [loadedPhone, setLoadedPhone] = useState<PhoneWorkspace | null>(null)
  const loadingPhone = paired && loadedPhone !== workspace
  const catalog = loadingPhone || (paired && storeError) ? null : cachedCatalog
  const [captureSupported] = useState(() => isVoiceCaptureSupported())
  const microphone = useMicrophoneSelection(captureSupported && !!catalog?.supported)

  useEffect(() => {
    // Always re-read on entering the tab: models can be removed or downloaded
    // by another window. A phone must not borrow the previous computer's catalog.
    let current = true
    void loadCatalog({ force: true }).then(() => {
      if (current && workspace) setLoadedPhone(workspace)
    })
    return () => { current = false }
  }, [loadCatalog, workspace])

  const header = (
    <SettingsPageHeader
      title={t('settings.tab.voice')}
      description={t(paired ? 'voice.settings.pairedDescription' : 'voice.settings.description')}
    />
  )

  if (!catalog) {
    return (
      <div className="w-full min-w-0 [&>*+*]:mt-7">
        {header}
        {!loadingPhone && storeError ? (
          <ErrorState
            size="lg"
            title={t('voice.settings.loadFailed')}
            detail={paired ? undefined : storeError}
            retryLabel={t('common.retry')}
            onRetry={() => { void loadCatalog({ force: true }) }}
          />
        ) : (
          <LoadingState size="md" label={t('common.loading')} />
        )}
      </div>
    )
  }

  if (!catalog.supported) {
    return (
      <div className="w-full min-w-0 [&>*+*]:mt-7">
        {header}
        <ErrorState
          size="lg"
          tone="strong"
          title={t('voice.settings.unsupported.title')}
          detail={t('voice.settings.unsupported.detail')}
        />
      </div>
    )
  }

  const { preferences, limits } = catalog
  const provider = selectActiveVoiceProvider({ catalog })

  return (
    <div className="w-full min-w-0">
      {header}

      <VoiceModelList catalog={catalog} readOnly={paired} />
      {!paired && <VoiceCorrectionSettings catalog={catalog} />}
      {!paired && (
        <div data-setting-section={t('voice.settings.vocabulary.title')} className="scroll-mt-4">
          <VoiceVocabularySettings catalog={catalog} />
        </div>
      )}

      <SettingsSection
        title={t('voice.settings.mic.title')}
        description={paired && !captureSupported ? undefined : t('voice.settings.mic.description')}
      >
        <SettingsGroup>
          {!captureSupported ? (
            <p className="px-4 py-3 text-[13px] leading-5 text-[var(--color-text-tertiary)]">
              {t(paired ? 'voice.composer.error.unavailable' : 'voice.settings.capture.unsupported')}
            </p>
          ) : (
            <>
              <VoiceSettingRow label={t('voice.settings.mic.label')}>
                <VoicePicker
                  label={t('voice.settings.mic.label')}
                  value={microphone.selectedId}
                  onChange={microphone.select}
                  items={[
                    { value: '', label: t('voice.settings.mic.systemDefault') },
                    // A saved device we cannot verify yet (names and ids stay
                    // hidden until permission) still has to be a real option, or
                    // the picker would claim "system default" while a device is set.
                    ...(microphone.selectedId && !microphone.devices.some(device => device.deviceId === microphone.selectedId)
                      ? [{ value: microphone.selectedId, label: t('voice.settings.mic.savedDevice') }]
                      : []),
                    ...microphone.devices.map((device, index) => ({
                      value: device.deviceId,
                      label: device.label || t('voice.settings.mic.unnamed', { index: index + 1 }),
                    })),
                  ]}
                />
              </VoiceSettingRow>
              {microphone.savedMissing || microphone.error || microphone.noInputDevices || microphone.needsPermission ? (
                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                  <div className="min-w-0 space-y-1 text-xs leading-[1.5]">
                    {microphone.savedMissing ? (
                      <p role="status" className="text-[var(--color-warning)]">{t('voice.settings.mic.missing')}</p>
                    ) : null}
                    {microphone.error ? (
                      <p role="alert" className="text-[var(--color-error)]">{t(recorderErrorKey({ code: microphone.error }))}</p>
                    ) : microphone.noInputDevices ? (
                      <p className="text-[var(--color-text-tertiary)]">{t('voice.settings.mic.noDevices')}</p>
                    ) : microphone.needsPermission ? (
                      // Before permission the browser hides names (and often the
                      // devices themselves), so this is not a problem to report.
                      <p className="text-[var(--color-text-tertiary)]">{t('voice.settings.mic.allowHint')}</p>
                    ) : null}
                  </div>
                  {microphone.needsPermission ? (
                    <Button
                      variant="secondary"
                      size="base"
                      className={paired ? 'min-h-11 self-start whitespace-normal sm:self-auto' : 'shrink-0 self-start sm:self-auto'}
                      loading={microphone.requesting}
                      onClick={() => { void microphone.requestPermission() }}
                    >
                      {t('voice.settings.mic.allowAccess')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </SettingsGroup>
      </SettingsSection>

      {captureSupported && !paired ? <VoiceShortcutSettings /> : null}

      <SettingsSection title={t('voice.settings.test.title')} description={paired ? undefined : t('voice.settings.test.description')}>
        <SettingsGroup>
          <SettingsBlock className="p-4">
            <VoiceTranscriptionTest
              deviceId={microphone.selectedId || undefined}
              providerId={preferences.providerId}
              language={preferences.language}
              maxSeconds={Math.max(1, Math.min(TEST_MAX_SECONDS, limits.maxAudioSeconds))}
              ready={provider?.preparation.phase === 'ready'}
              captureSupported={captureSupported}
            />
          </SettingsBlock>
        </SettingsGroup>
      </SettingsSection>
    </div>
  )
}
