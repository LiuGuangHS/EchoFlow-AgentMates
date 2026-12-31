import { useId, useLayoutEffect, useRef, useState } from 'react'

import { settingsApi } from '@/api/settings'
import { SettingsBlock, SettingsGroup, SettingsSection } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Field } from '@/components/ui/Field'
import { Input } from '@/components/ui/Input'
import { useTranslation } from '@/i18n'
import { useSessionStore } from '@/stores/sessionStore'
import { DEFAULT_CLEANUP_PERIOD_DAYS, MAX_CLEANUP_PERIOD_DAYS, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'

type Preview =
  | { status: 'pending' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; days: number; savedDays: number; files: number; saving?: boolean; error?: string }

export function SessionRetentionSettings({ owner }: { owner: AbortSignal }) {
  const translate = useTranslation()
  const cleanupPeriodDays = useSettingsStore(state => state.cleanupPeriodDays)
  const setCleanupPeriodDays = useSettingsStore(state => state.setCleanupPeriodDays)
  const addToast = useUIStore(state => state.addToast)
  const savedDays = cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
  const [input, setInput] = useState(String(savedDays))
  const [preview, renderPreview] = useState<Preview>()
  const activePreview = useRef<Preview>()
  const confirmationErrorId = useId()

  function setPreview(next?: Preview) {
    activePreview.current = next
    renderPreview(next)
  }

  useLayoutEffect(() => {
    setInput(String(savedDays))
    const current = activePreview.current
    // Our optimistic write and its rollback both belong to the same confirmation.
    if (current?.status === 'ready' && (current.savedDays === savedDays || (current.saving && current.days === savedDays))) return
    setPreview()
  }, [cleanupPeriodDays, savedDays])

  const days = Number(input)
  const inputError = input === ''
    ? translate('settings.general.sessionRetentionRequired')
    : !/^\d+$/.test(input) || days > MAX_CLEANUP_PERIOD_DAYS
      ? translate('settings.general.sessionRetentionRange', { max: String(MAX_CLEANUP_PERIOD_DAYS) })
      : undefined
  const confirmation = preview?.status === 'ready' ? preview : undefined
  const canSave = !inputError && days !== savedDays && !confirmation && preview?.status !== 'pending'

  function isCurrentPreview(expected?: Preview) {
    return !owner.aborted && activePreview.current === expected
  }

  async function previewCleanup() {
    if (!canSave || !isCurrentPreview(preview)) return
    const request = { status: 'pending' } as const
    setPreview(request)
    try {
      const result = await settingsApi.cleanupSessions(days, true)
      if (!isCurrentPreview(request)) return
      if (result.ok !== true || result.dryRun !== true || result.days !== days ||
          result.errors !== 0 || !Number.isSafeInteger(result.files) || result.files < 0) {
        throw new Error(translate('publicAccess.genericError'))
      }
      setPreview({ status: 'ready', days, savedDays, files: result.files })
    } catch (error) {
      if (!isCurrentPreview(request)) return
      const message = error instanceof Error ? error.message : String(error)
      setPreview({ status: 'failed', message })
    }
  }

  async function confirmCleanup() {
    if (!confirmation || confirmation.saving || !isCurrentPreview(confirmation)) return
    const currentDays = useSettingsStore.getState().cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
    if (currentDays !== confirmation.savedDays) {
      setPreview()
      return
    }
    const saving = { ...confirmation, saving: true, error: undefined }
    setPreview(saving)
    try {
      if (currentDays !== confirmation.days) await setCleanupPeriodDays(confirmation.days)
      if (!isCurrentPreview(saving)) return
      if (useSettingsStore.getState().cleanupPeriodDays !== confirmation.days) {
        setPreview({ status: 'failed', message: translate('publicAccess.genericError') })
        return
      }
      const result = await settingsApi.cleanupSessions(confirmation.days)
      if (!isCurrentPreview(saving)) return
      setPreview()
      addToast({
        type: 'success',
        message: result.errors > 0
          ? translate('settings.general.sessionRetentionSavedPartial', {
              count: String(result.files),
              errors: String(result.errors),
            })
          : translate('settings.general.sessionRetentionSaved', { count: String(result.files) }),
      })
      void useSessionStore.getState().fetchSessions()
    } catch (error) {
      if (!isCurrentPreview(saving)) return
      const stored = useSettingsStore.getState().cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
      if (stored !== confirmation.savedDays && stored !== confirmation.days) {
        setPreview()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      setPreview({ ...confirmation, savedDays: stored, saving: false, error: message })
    }
  }

  const title = translate('settings.general.sessionRetentionLabel')
  return (
    <SettingsSection
      title={translate('settings.general.sessionRetentionTitle')}
      description={translate('settings.general.sessionRetentionDescription')}
    >
      <SettingsGroup>
        <SettingsBlock>
          <Field
            hint={translate('settings.general.sessionRetentionHint')}
            error={preview?.status === 'failed' ? preview.message : inputError}
          >
            {control => (
              <div data-setting-title={title} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <label htmlFor={control.id} className="text-[13px] font-medium text-[var(--color-text-primary)]">
                    {title}
                  </label>
                  <span className="text-xs text-[var(--color-text-secondary)]">
                    {savedDays === 0
                      ? translate('settings.general.sessionRetentionCurrentOff')
                      : translate('settings.general.sessionRetentionCurrent', { days: String(savedDays) })}
                  </span>
                </div>
                <Input
                  {...control}
                  size="md"
                  type="number"
                  min={0}
                  max={MAX_CLEANUP_PERIOD_DAYS}
                  step={1}
                  inputMode="numeric"
                  className="min-w-0 tabular-nums aria-[invalid=true]:border-[var(--color-error)]"
                  containerClassName="w-[240px] max-w-full"
                  value={input}
                  aria-invalid={inputError ? true : undefined}
                  disabled={!!confirmation}
                  onChange={event => {
                    setInput(event.currentTarget.value)
                    setPreview()
                  }}
                  unit={translate('settings.general.sessionRetentionUnit')}
                  actions={(
                    <Button
                      size="base"
                      variant="secondary"
                      disabled={!canSave}
                      loading={preview?.status === 'pending'}
                      onClick={() => void previewCleanup()}
                    >
                      {translate('settings.general.sessionRetentionSave')}
                    </Button>
                  )}
                />
              </div>
            )}
          </Field>
        </SettingsBlock>
      </SettingsGroup>
      {confirmation && (
        <ConfirmDialog
          open
          onClose={() => setPreview()}
          onConfirm={confirmCleanup}
          title={translate('settings.general.sessionRetentionConfirmTitle')}
          body={(
            <div className="space-y-2 text-[13px] leading-6">
              <p>
                {confirmation.days === 0
                  ? translate('settings.general.sessionRetentionConfirmDisable')
                  : translate('settings.general.sessionRetentionConfirmDelete', { days: String(confirmation.days) })}
              </p>
              <p className="text-[var(--color-text-secondary)]">
                {translate('settings.general.sessionRetentionPreview', { count: String(confirmation.files) })}
              </p>
              {confirmation.error && <p id={confirmationErrorId} role="alert" className="text-[var(--color-error)]">{confirmation.error}</p>}
            </div>
          )}
          confirmLabel={translate('settings.general.sessionRetentionConfirmAction')}
          confirmDescribedBy={confirmation.error ? confirmationErrorId : undefined}
          cancelLabel={translate('common.cancel')}
          confirmVariant="danger"
          loading={confirmation.saving}
        />
      )}
    </SettingsSection>
  )
}
