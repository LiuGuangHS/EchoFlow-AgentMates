import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Check, CircleAlert } from 'lucide-react'

import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { ModelWriteConflictError } from '@/api/models'
import type { ProviderRecord } from '@/api/providers'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { SearchField } from '@/components/ui/SearchField'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SelectField } from '@/components/ui/SelectField'
import { cx } from '@/lib/cx'
import { useTranslation } from '../../i18n'
import { getAutoCompactWindowErrorKey, parseAutoCompactWindowInput } from '../../lib/providerModelContext'
import { checkProviderRevision } from '../../lib/providerModels'
import { ProviderRefreshError, useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import {
  MAGPIE_PRESET_ID,
  formatTokenLimit,
  groupMagpieModels,
  isMagpieProvider,
  useMagpieStore,
} from '../../stores/magpieStore'
import type { MagpieModel, ModelMapping } from '../../types/provider'

/** Magpie's own default for Claude Code on models with a longer window (its "working window"). */
export const MAGPIE_WORKING_WINDOW = 272_000

type CompactMode = 'full' | 'working' | 'custom'

type FormProps = {
  onClose: () => void
  provider?: ProviderRecord
}

const saveErrors = {
  save: 'settings.providers.magpie.saveFailed',
  conflict: 'settings.providers.editConflict',
  saved: 'settings.providers.savedRefreshFailed',
  settings: 'settings.providers.savedRefreshFailed',
  verify: 'settings.providers.magpie.verifyDefault',
  unknown: 'remoteHost.syncUnknown',
} as const

type SaveFailure = { step: keyof typeof saveErrors } | { step: 'activate'; providerId: string; expectedRevision?: string }

function listedMagpieRevision(providerId: string) {
  const { providers, isLoading, error } = useProviderStore.getState()
  if (isLoading || error) throw new ProviderRefreshError(error)
  const listed = providers.find(entry => entry.id === providerId)
  if (listed && !isMagpieProvider(listed)) throw new ApiError(409, { error: 'CONFLICT' })
  return listed?.editRevision
}

type CatalogRead = ReturnType<typeof useProviderStore.getState>['catalogRead']

function activationFailure(
  providerId: string,
  refused: boolean,
  expectedRevision: string | undefined,
  priorCatalog: CatalogRead,
): SaveFailure {
  // A changed default can be visible in a successful list even if the following model read failed.
  const { activeId, providers, isLoading, error, catalogRead } = useProviderStore.getState()
  const listed = !isLoading && (!error || (catalogRead && catalogRead !== priorCatalog))
  const saved = listed && providers.find(entry => entry.id === providerId)
  if (saved && (!isMagpieProvider(saved) || saved.editRevision !== expectedRevision)) return { step: 'conflict' }
  if (saved && activeId === providerId) return { step: 'settings' }
  if (refused) return { step: 'activate', providerId, expectedRevision }
  return { step: listed ? 'verify' : 'unknown' }
}

function compactModeOf(window: number | undefined): CompactMode {
  if (window === undefined) return 'full'
  return window === MAGPIE_WORKING_WINDOW ? 'working' : 'custom'
}

function matchesQuery(model: MagpieModel, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return true
  const text = [model.displayName, model.id, model.providerName ?? '', model.provider].join('\n').toLowerCase()
  return terms.every((term) => text.includes(term))
}

function useModelChoice(saved: string, models: MagpieModel[], catalogKnown: boolean) {
  const [{ value, needsPick }, setChoice] = useState({ value: saved, needsPick: false })
  const model = models.find(item => item.runtimeId === value)
  // Only a complete catalog can withdraw a draft choice. A saved ID may outlive its listing.
  if (catalogKnown && value && value !== saved && !model && !needsPick) {
    setChoice({ value, needsPick: true })
  }

  function choose(runtimeId: string) {
    setChoice({ value: runtimeId, needsPick: false })
  }

  return { value, model, needsPick, choose }
}

const TAG = 'inline-flex h-[18px] items-center rounded-[var(--radius-xs)] px-1.5 text-[11px]'
const TAG_NEUTRAL = cx(TAG, 'bg-[var(--color-surface-container)] text-[var(--color-text-tertiary)]')
const TAG_WARNING = cx(TAG, 'bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]')

/**
 * Connects Magpie (no provider passed) or edits the saved Magpie provider.
 * The catalog, each model's window and reply limit come from the gateway; the
 * user only picks the main model, the background model and when to compact.
 */
export function MagpieProviderDialog({ open, ...props }: FormProps & { open: boolean }) {
  const { provider } = props
  const [form, setForm] = useState({ provider, version: 0 })
  const previous = form.provider
  // A replacement account can reuse the provider ID. Keep credentials out of React keys.
  if (previous !== provider && (
    previous?.id !== provider?.id || previous?.baseUrl !== provider?.baseUrl ||
    previous?.apiKey !== provider?.apiKey || previous?.hasApiKey !== provider?.hasApiKey ||
    JSON.stringify(previous?.credentialSource) !== JSON.stringify(provider?.credentialSource) ||
    previous?.models.main !== provider?.models.main || previous?.models.haiku !== provider?.models.haiku ||
    previous?.autoCompactWindow !== provider?.autoCompactWindow
  )) {
    setForm({ provider, version: form.version + 1 })
  }
  return open ? <MagpieProviderForm key={form.version} {...props} /> : null
}

function MagpieProviderForm({ onClose, provider }: FormProps) {
  const t = useTranslation()
  const editing = provider !== undefined
  const saved = provider?.models
  const savedBackground = saved?.haiku && saved.haiku !== saved.main ? saved.haiku : ''
  const snapshot = useMagpieStore(store => provider
    ? store.editor?.providerId === provider.id ? store.editor.state : null
    : store.state)
  const refreshing = useMagpieStore(store => provider
    ? store.editor?.providerId === provider.id && store.editor.loading
    : store.loading)
  const refresh = useMagpieStore((store) => store.refresh)
  const openApp = useMagpieStore((store) => store.open)
  const createProvider = useProviderStore((store) => store.createProvider)
  const updateProvider = useProviderStore((store) => store.updateProvider)
  const activateProvider = useProviderStore((store) => store.activateProvider)
  const fetchProviders = useProviderStore((store) => store.fetchProviders)
  const fetchSettings = useSettingsStore((store) => store.fetchAll)
  const backgroundId = useId()
  const catalogErrorId = useId()
  const saveErrorId = useId()

  const [query, setQuery] = useState('')
  const [compactMode, setCompactMode] = useState<CompactMode>(compactModeOf(provider?.autoCompactWindow))
  const [customCompact, setCustomCompact] = useState(
    compactModeOf(provider?.autoCompactWindow) === 'custom' ? String(provider?.autoCompactWindow) : '',
  )
  const [saving, setSaving] = useState(false)
  const [editRevision, setEditRevision] = useState(provider?.editRevision)
  const [failure, setFailure] = useState<SaveFailure>()
  const submitting = useRef(false)
  const [openUnsupported, setOpenUnsupported] = useState(false)

  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  const [owner] = useState(connection)
  const disconnected = connection !== owner
  const mounted = useRef(false)
  const isCurrent = useCallback(() => mounted.current && !owner.aborted, [owner])
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  function close() {
    if (!mounted.current) return
    mounted.current = false
    onClose()
  }

  // On failure the store retains the previous response, which may belong to another account.
  const [cached] = useState(snapshot)
  const [checked, setChecked] = useState<boolean>()
  const probed = useRef(false)
  const checkCatalog = useCallback(async () => {
    if (!isCurrent()) return
    const result = await refresh({ force: true, providerId: provider?.id })
    if (isCurrent()) setChecked(result !== null)
  }, [isCurrent, refresh, provider?.id])
  useEffect(() => {
    // A second opening probe can supersede the receipt for limits persisted by the first.
    if (probed.current) return
    probed.current = true
    void checkCatalog()
  }, [checkCatalog])

  const state = !disconnected && (checked || snapshot !== cached) ? snapshot : null
  // A probe can persist a new port or limits. Follow only writes based on this edit.
  const update = state?.catalogUpdate
  useEffect(() => {
    if (!update?.editRevision) return
    setEditRevision(current => current && current === update.previousRevision ? update.editRevision : current)
  }, [update])

  const loading = refreshing || (!state && checked === undefined)
  const status = state?.status
  const running = status?.running === true
  const models = useMemo(() => state?.models ?? [], [state])
  const catalogKnown = running && !loading && Array.isArray(state?.models)
  const readFailed = !disconnected && !loading && (!status || (running && !catalogKnown))
  const groups = useMemo(
    () => groupMagpieModels(models.filter((model) => matchesQuery(model, query))),
    [models, query],
  )
  const mainChoice = useModelChoice(saved?.main ?? '', models, catalogKnown)
  const backgroundChoice = useModelChoice(savedBackground, models, catalogKnown)
  const { value: main, model: selected } = mainChoice
  const { value: background, model: selectedBackground } = backgroundChoice
  const unknownWindow = models.filter((model) => !model.isGroup && model.contextWindow === undefined)
  const customError = compactMode === 'custom' ? getAutoCompactWindowErrorKey(customCompact) : null
  const customMissing = compactMode === 'custom' && parseAutoCompactWindowInput(customCompact) === undefined
  const refreshOnly = failure?.step === 'settings'
  const locked = saving || (failure !== undefined && failure.step !== 'save')
  const ready = catalogKnown && !!main && !customMissing && !mainChoice.needsPick && !backgroundChoice.needsPick
  const canSave = !saving && (refreshOnly || failure?.step === 'activate' || (!locked && ready))

  function saveLabel() {
    if (editing) return t('common.save')
    if (failure?.step === 'activate') return t('settings.providers.setDefault')
    if (refreshOnly) return t('settings.adapters.channel.refresh')
    return t('settings.providers.magpie.connectAndActivate')
  }

  const handleOpenApp = async () => {
    if (!isCurrent()) return
    const result = await openApp()
    if (!isCurrent()) return
    if (result.unsupported) setOpenUnsupported(true)
    else void checkCatalog()
  }

  const handleSave = async () => {
    if (!canSave || !isCurrent() || submitting.current) return
    submitting.current = true
    setSaving(true)
    let accepted = refreshOnly
    let priorCatalog: CatalogRead
    let createdId = failure?.step === 'activate' ? failure.providerId : undefined
    let expectedRevision = failure?.step === 'activate' ? failure.expectedRevision : undefined
    const mapping: ModelMapping = {
      ...saved,
      main,
      haiku: background || main,
      sonnet: saved?.sonnet && saved.sonnet !== saved.main ? saved.sonnet : main,
      opus: saved?.opus && saved.opus !== saved.main ? saved.opus : main,
    }
    const autoCompactWindow = compactMode === 'full'
      ? null
      : compactMode === 'working'
        ? MAGPIE_WORKING_WINDOW
        : parseAutoCompactWindowInput(customCompact) ?? null
    try {
      if (editing) {
        const original = provider.models
        const modelsChanged = main !== original.main || mapping.haiku !== (original.haiku || original.main)
        await updateProvider(provider.id, {
          ...(modelsChanged && { models: mapping }),
          autoCompactWindow,
          ...(editRevision && { expectedRevision: editRevision }),
        })
      } else if (!refreshOnly && !createdId && status) {
        const created = await createProvider({
          presetId: MAGPIE_PRESET_ID,
          name: 'Magpie',
          apiKey: '',
          baseUrl: status.baseUrl,
          apiFormat: 'anthropic',
          models: mapping,
          ...(autoCompactWindow !== null && { autoCompactWindow }),
        })
        if (!isCurrent()) return
        if (!created?.id?.trim() || !isMagpieProvider(created)) {
          setFailure({ step: 'unknown' })
          return
        }
        createdId = created.id
        // createProvider reads the list, where the host supplies the initial revision.
        expectedRevision = listedMagpieRevision(createdId)
        if (created.editRevision !== undefined) checkProviderRevision(created.editRevision, expectedRevision)
        const probe = await refresh({ force: true, providerId: createdId })
        if (!isCurrent()) return
        if (!probe && expectedRevision !== undefined) {
          setFailure({ step: 'saved' })
          return
        }
        // Only this probe's port and model limit write can advance the creation revision.
        const change = probe?.catalogUpdate
        if (change) {
          if (!expectedRevision || change.previousRevision !== expectedRevision || !change.editRevision) {
            setFailure({ step: 'conflict' })
            return
          }
          expectedRevision = change.editRevision
          await fetchProviders()
        }
      }
      if (createdId) {
        if (!isCurrent()) return
        checkProviderRevision(expectedRevision, listedMagpieRevision(createdId))
        priorCatalog = useProviderStore.getState().catalogRead
        await activateProvider(createdId, {
          isCurrent,
          expectedRevision,
          // The POST may already have succeeded when a later model or settings read fails.
          onAccepted: () => { accepted = true },
        })
        if (!isCurrent()) return
        if (!accepted) {
          setFailure({ step: 'verify' })
          return
        }
      }
      if (refreshOnly && useProviderStore.getState().error) {
        await fetchProviders()
        if (!isCurrent()) return
        const { error, isLoading } = useProviderStore.getState()
        if (error || isLoading) throw new ProviderRefreshError(error)
      }
      if (accepted && isCurrent()) await fetchSettings()
      if (isCurrent()) close()
    } catch (error) {
      if (!isCurrent()) return
      const refused = error instanceof ApiError && [400, 401, 403, 404, 405, 409, 422].includes(error.status)
      if (accepted) {
        setFailure({ step: 'settings' })
      } else if (createdId && error instanceof ApiError && error.status === 409) {
        setFailure({ step: 'conflict' })
      } else if (error instanceof ProviderRefreshError) {
        setFailure({ step: 'saved' })
      } else if (createdId) {
        setFailure(activationFailure(createdId, refused, expectedRevision, priorCatalog))
      } else if (error instanceof ModelWriteConflictError) {
        setFailure({ step: 'saved' })
      } else if (editing && error instanceof ApiError && error.status === 409) {
        setFailure({ step: 'conflict' })
        void fetchProviders()
      } else if (editing || refused) {
        setFailure({ step: 'save' })
      } else {
        setFailure({ step: 'unknown' })
        void fetchProviders()
      }
    } finally {
      submitting.current = false
      if (isCurrent()) setSaving(false)
    }
  }

  const modelTags = (model: MagpieModel) => (
    <span className="flex shrink-0 flex-wrap justify-end gap-1.5">
      {model.contextWindow !== undefined ? (
        <span className={TAG_NEUTRAL}>{t('settings.providers.magpie.contextTag', { size: formatTokenLimit(model.contextWindow) })}</span>
      ) : model.isGroup ? null : (
        <span className={TAG_WARNING}>{t('settings.providers.magpie.unknownContext')}</span>
      )}
      {model.reasoningEfforts.length > 0 && <span className={TAG_NEUTRAL}>{t('settings.providers.magpie.reasoningTag')}</span>}
      {model.images && <span className={TAG_NEUTRAL}>{t('settings.providers.magpie.imagesTag')}</span>}
    </span>
  )

  return (
    <Modal
      open
      onClose={close}
      title={t(editing ? 'settings.providers.magpie.editTitle' : 'settings.providers.magpie.connectTitle')}
      width={600}
      typography="interface"
      footer={disconnected ? <Button onClick={close}>{t('common.close')}</Button> : (
        <>
          <Button variant="secondary" onClick={close} disabled={saving}>{t('common.cancel')}</Button>
          <Button
            onClick={() => void handleSave()}
            aria-describedby={failure && !saving ? saveErrorId : undefined}
            loading={saving}
            disabled={!canSave}
          >
            {saveLabel()}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        {status && running && state?.models && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-text-tertiary)]">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--color-success)]" />
            <span>{t('settings.providers.magpie.running', { count: models.length })}</span>
            <span className="break-all font-mono text-[11px]">{status.baseUrl}</span>
          </div>
        )}
        {!editing && running && (
          <p className="text-[13px] leading-5 text-[var(--color-text-secondary)]">{t('settings.providers.magpie.connectDescription')}</p>
        )}
        {readFailed && (
          <div className="flex flex-wrap items-center gap-2">
            <p id={catalogErrorId} role="alert" className="text-[13px] text-[var(--color-error)]">
              {t('settings.providers.fetchModelsErrorUnknown')}
            </p>
            <Button
              variant="secondary"
              size="sm"
              aria-describedby={catalogErrorId}
              onClick={() => void checkCatalog()}
            >
              {t('settings.providers.magpie.recheck')}
            </Button>
          </div>
        )}

        {disconnected ? (
          <p role="status" className="text-sm text-[var(--color-text-secondary)]">{t('status.disconnected')}</p>
        ) : status && !running ? (
          <div role="status" className="rounded-[var(--radius-lg)] bg-[var(--color-surface-container)] px-4 py-3">
            <div className="text-sm font-semibold text-[var(--color-text-primary)]">{t('settings.providers.magpie.notRunningTitle')}</div>
            <p className="mt-1 text-[13px] leading-5 text-[var(--color-text-secondary)]">
              {t(openUnsupported ? 'settings.providers.magpie.openAppManually' : 'settings.providers.magpie.notRunningBody')}
            </p>
            <div className="mt-3 flex gap-2">
              {!openUnsupported && (
                <Button variant="secondary" size="sm" onClick={() => void handleOpenApp()}>{t('settings.providers.magpie.openApp')}</Button>
              )}
              <Button variant="ghost" size="sm" loading={loading} onClick={() => void checkCatalog()}>
                {t('settings.providers.magpie.recheck')}
              </Button>
            </div>
          </div>
        ) : running ? (
          <>
            <SearchField
              value={query}
              onChange={setQuery}
              label={t('settings.providers.magpie.searchLabel')}
              clearLabel={t('settings.providers.search.clear')}
              placeholder={t('settings.providers.magpie.searchPlaceholder', { count: models.length })}
            />
            <div
              role="radiogroup"
              aria-label={t('settings.providers.mainModel')}
              className="max-h-[320px] overflow-y-auto rounded-[var(--radius-lg)] border border-[var(--color-border)] p-1"
            >
              {main && !selected && (
                <button
                  type="button"
                  role="radio"
                  aria-checked="true"
                  disabled
                  className="flex w-full items-center gap-3 rounded-[var(--radius-md)] bg-[var(--color-surface-hover)] px-2.5 py-1.5 text-left"
                >
                  <span className="min-w-0 flex-1 break-all font-mono text-[13px] text-[var(--color-text-primary)]">{main}</span>
                  {catalogKnown && <span className={TAG_WARNING}>{t('echoflowsihub.unavailable')}</span>}
                </button>
              )}
              {catalogKnown && models.length === 0 ? (
                <p className="px-3 py-6 text-center text-[13px] text-[var(--color-text-tertiary)]">{t('settings.providers.magpie.noModels')}</p>
              ) : groups.map((group) => (
                <div key={group.key}>
                  <div className="px-2.5 pb-1 pt-2.5 text-xs font-semibold text-[var(--color-text-tertiary)]">
                    {group.label ?? t('settings.providers.magpie.routingGroups')}
                  </div>
                  {group.models.map((model) => {
                    const isSelected = model.runtimeId === main && !mainChoice.needsPick
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        disabled={locked}
                        onClick={() => mainChoice.choose(model.runtimeId)}
                        className={cx(
                          'flex w-full items-center gap-3 rounded-[var(--radius-md)] px-2.5 py-1.5 text-left transition-colors duration-150',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]',
                          isSelected ? 'bg-[var(--color-surface-hover)]' : 'hover:bg-[var(--color-surface-hover)]',
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-[var(--color-text-primary)]">{model.displayName}</span>
                          <span className="block truncate font-mono text-[11px] text-[var(--color-text-tertiary)]">{model.id}</span>
                        </span>
                        {modelTags(model)}
                        <Check
                          aria-hidden="true"
                          size={14}
                          strokeWidth={2}
                          className={cx('shrink-0 text-[var(--color-brand)]', !isSelected && 'invisible')}
                        />
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>

            {mainChoice.needsPick && selected && (
              <p role="status" className="text-xs text-[var(--color-text-secondary)]">
                {t('settings.providers.fetchModelsPick', { label: t('settings.providers.mainModel') })}
              </p>
            )}

            {selected && !selected.isGroup && selected.contextWindow === undefined && (
              <div role="note" className="flex gap-2 rounded-[var(--radius-md)] bg-[var(--color-warning-container)] px-3 py-2.5 text-xs leading-[18px] text-[var(--color-on-warning-container)]">
                <CircleAlert aria-hidden="true" size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" />
                <span>{t('settings.providers.magpie.unknownContextNote')}</span>
              </div>
            )}

            <SelectField
              id={backgroundId}
              label={t('settings.providers.magpie.backgroundModel')}
              value={background}
              disabled={locked}
              onChange={backgroundChoice.choose}
              options={[
                { value: '', label: t('settings.providers.magpie.sameAsMain') },
                ...(background && !selectedBackground ? [{
                  value: background,
                  label: catalogKnown ? `${t('echoflowsihub.unavailable')} · ${background}` : background,
                  disabled: true,
                }] : []),
                ...models.map((model) => ({ value: model.runtimeId, label: `${model.displayName} (${model.id})` })),
              ]}
            />
            {backgroundChoice.needsPick && selectedBackground && (
              <Button
                variant="secondary"
                size="base"
                className="max-w-full self-start"
                disabled={locked}
                onClick={() => backgroundChoice.choose(background)}
              >
                {t('common.select')} <span className="truncate font-mono">{background}</span>
              </Button>
            )}

            {editing && (
              <section className="mt-1 border-t border-[var(--color-border)] pt-4">
                <h3 className="text-[13px] font-semibold text-[var(--color-text-secondary)]">{t('settings.providers.magpie.contextSection')}</h3>
                <p className="mt-1 text-xs leading-[18px] text-[var(--color-text-tertiary)]">{t('settings.providers.magpie.contextSectionHint')}</p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <span className="text-[13px] text-[var(--color-text-primary)]">{t('settings.providers.magpie.autoCompact')}</span>
                  <SegmentedControl
                    label={t('settings.providers.magpie.autoCompact')}
                    value={compactMode}
                    onChange={setCompactMode}
                    items={[
                      { value: 'full', label: t('settings.providers.magpie.compactFull'), disabled: locked },
                      { value: 'working', label: t('settings.providers.magpie.compactWorking'), disabled: locked },
                      { value: 'custom', label: t('settings.providers.magpie.compactCustom'), disabled: locked },
                    ]}
                  />
                </div>
                {compactMode === 'custom' && (
                  <Input
                    containerClassName="mt-3 max-w-[260px]"
                    label={t('settings.providers.magpie.compactCustomLabel')}
                    disabled={locked}
                    inputMode="numeric"
                    value={customCompact}
                    onChange={(event) => setCustomCompact(event.target.value)}
                    error={customError ? t(customError === 'number' ? 'settings.providers.autoCompactWindowNumberError' : 'settings.providers.autoCompactWindowRangeError') : undefined}
                  />
                )}
                <p className="mt-2 text-xs leading-[18px] text-[var(--color-text-tertiary)]">{t('settings.providers.magpie.compactHint')}</p>

                {unknownWindow.length > 0 && (
                  <div className="mt-3 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3.5 py-3">
                    <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-[var(--color-text-secondary)]">
                      {t('settings.providers.magpie.unknownModelsTitle')}
                      <span className={TAG_WARNING}>{t('settings.providers.magpie.unknownModelsCount', { count: unknownWindow.length })}</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {unknownWindow.map((model) => (
                        <span key={model.id} className="inline-flex h-[22px] items-center rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 font-mono text-[11px] text-[var(--color-text-secondary)]">
                          {model.id}
                        </span>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-[var(--color-text-tertiary)]">{t('settings.providers.magpie.unknownModelsHint')}</p>
                  </div>
                )}
              </section>
            )}
          </>
        ) : loading ? (
          <p className="py-6 text-center text-[13px] text-[var(--color-text-tertiary)]">{t('common.loading')}</p>
        ) : null}

        {failure && !saving && !disconnected && (
          <p id={saveErrorId} role="alert" className="text-[13px] text-[var(--color-error)]">
            {!editing && failure.step === 'conflict' && <>{t('settings.adapters.saved')} · </>}
            {failure.step === 'activate'
              ? <>{t('settings.adapters.saved')} · {t('settings.providers.requestFailed')}</>
              : t(saveErrors[failure.step])}
          </p>
        )}
      </div>
    </Modal>
  )
}
