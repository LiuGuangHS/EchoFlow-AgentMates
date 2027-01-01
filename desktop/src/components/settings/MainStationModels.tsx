import { useEffect, useId, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { connectionSignal } from '@/api/connectionLifetime'
import { echoflowApi, type EchoFlowAccount, type EchoFlowFreeSelection, type EchoFlowFreeTierStatus } from '@/api/echoflow'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { useTranslation, type TranslationKey } from '@/i18n'
import { channelFailure, channelModel, channelSelectionIssue, mainProvider, mainProviderModels, setupMessages, type MainSetupState, type MainUse } from '@/lib/echoFlowChannels'
import { reloadProviderDefaults, useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SavedProvider } from '@/types/provider'
import type { RuntimeSelection } from '@/types/runtime'
import { SiHubModelActions, SiHubModelReplacement } from './SiHubModelActions'

type Props = {
  account: EchoFlowAccount
  busy: boolean
  otherLoginActive?: boolean
  attempts: Partial<Record<MainUse, MainSetupState>>
  onUseFree: (input?: EchoFlowFreeSelection, syncOnly?: boolean) => void
  onCancelSetup: (use: MainUse) => void
  onUsePaid: () => void
  onStart?: (selection: RuntimeSelection) => void
}

type ModelActionsProps = Pick<Props, 'account' | 'busy' | 'onStart'> & {
  use: MainUse
  provider: SavedProvider
  modelId?: string
  models: string[]
}

function MainModelActions({ account, use, provider, modelId, models, busy, onStart }: ModelActionsProps) {
  const t = useTranslation()
  const [owner] = useState(connectionSignal)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<TranslationKey>()
  const [draft, setDraft] = useState<RuntimeSelection>()
  const [unconfirmed, setUnconfirmed] = useState<{ id: string; revision?: string }>()
  const version = useRef(0)
  const active = useProviderStore(state => state.activeId === provider.id)
  const choosing = useSettingsStore(state => state.modelSelectionPending)
  const loading = useProviderStore(state => state.isLoading)
  const catalogReady = useProviderStore(state => state.hasLoadedProviders && !state.error) && !loading
  useEffect(() => () => { version.current++ }, [])

  const setDefault = async (id: string, checkOnly = false) => {
    if (busy || saving || owner.aborted) return
    const requested = checkOnly && unconfirmed ? unconfirmed : { id, revision: provider.editRevision }
    const request = ++version.current
    const current = () => version.current === request && !owner.aborted
    let accepted = checkOnly
    setSaving(true)
    setMessage(undefined)
    try {
      if (checkOnly) {
        if (!await reloadProviderDefaults(provider.credentialSource?.kind, provider.id)) throw new Error('Default not confirmed')
      } else {
        await useProviderStore.getState().activateProvider(provider.id, {
          selectModelId: id, expectedRevision: provider.editRevision,
          isCurrent: () => current() && useProviderStore.getState().providers.includes(provider),
          onAccepted: () => { accepted = true },
        })
      }
      if (!current()) return
      const state = useProviderStore.getState()
      const settings = useSettingsStore.getState()
      const live = mainProvider(use, account, state.providers, state.activeId)
      const observed = channelModel(live, state.activeId, settings)
      const changed = live?.id !== provider.id || live.editRevision !== requested.revision
      if (!state.error && !state.isLoading && state.hasLoadedProviders &&
          (changed || (checkOnly && (state.activeId !== provider.id || (observed && observed !== id))))) {
        setUnconfirmed(undefined)
        setMessage('echoflowsihub.providerConflict')
        return
      }
      if (!accepted || state.error || state.isLoading || !state.hasLoadedProviders || state.activeId !== provider.id ||
          changed || settings.modelCatalogProviderId !== provider.id || observed !== id) {
        throw new Error('Default not confirmed')
      }
      setUnconfirmed(undefined)
      setMessage('echoflowsihub.defaultSaved')
    } catch (error) {
      if (!current()) return
      setUnconfirmed(accepted ? requested : undefined)
      setMessage(accepted ? 'echoflowsihub.defaultUnconfirmed' : channelFailure(error) ?? 'model.configurationApplyFailed')
    } finally {
      if (current()) setSaving(false)
    }
  }

  const issue = channelSelectionIssue(provider, models, draft)
  const ready = modelId && catalogReady && !busy && !saving && !unconfirmed && !choosing && !issue &&
    (!message || message === 'echoflowsihub.defaultSaved')
  const notice = message === 'echoflowsihub.defaultSaved' && (!active || !ready) ? undefined : message
  return <>
    {use === 'free' && ready && <Badge tone="success">{t('settings.echoflowAPIOfficialLogin.freeReady')}</Badge>}
    <SiHubModelActions provider={provider} models={models} modelId={modelId} isDefault={active}
      billing={use === 'free' ? 'echoflowsihub.freeBilling' : 'echoflowsihub.paidBilling'}
      adjustment={{ value: draft, onChange: setDraft }}
      busy={busy || saving || !!unconfirmed || !catalogReady}
      onDefault={id => void setDefault(id)} onStart={selection => onStart?.(selection)} />
    {(!modelId || !catalogReady) && !loading && !unconfirmed && !saving && !choosing && <div className="flex flex-wrap items-center gap-2 text-sm">
      <p role="alert">{t('echoflowsihub.confirmFailed')}</p>
      <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
        setSaving(true)
        try {
          await reloadProviderDefaults(provider.credentialSource?.kind, provider.id)
        } catch {
          // The catalog stays unconfirmed and the read-only retry remains available.
        } finally {
          setSaving(false)
        }
      }}>{t('common.retry')}</Button>
    </div>}
    {notice && notice !== issue && <div className="flex flex-wrap items-center gap-2 text-sm">
      <p role={notice === 'echoflowsihub.defaultSaved' ? 'status' : 'alert'}>{t(notice)}</p>
      {unconfirmed && <Button size="sm" variant="secondary" disabled={busy || saving}
        onClick={() => void setDefault(unconfirmed.id, true)}>{t('common.retry')}</Button>}
    </div>}
  </>
}

export function MainStationModels({ account, busy, otherLoginActive, attempts, onUseFree, onUsePaid, onCancelSetup, onStart }: Props) {
  const t = useTranslation()
  const consentId = useId()
  const paidInfoId = useId()
  const [owner] = useState(connectionSignal)
  const [status, setStatus] = useState<EchoFlowFreeTierStatus>()
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState<TranslationKey>()
  const [refresh, setRefresh] = useState(0)
  const lastRefresh = useRef(0)
  const { providers, activeId, error, isLoading, hasLoadedProviders } = useProviderStore()
  useEffect(() => {
    if (busy) return
    let cancelled = false
    setLoading(true)
    setReadError(undefined)
    const force = lastRefresh.current !== refresh
    lastRefresh.current = refresh
    void echoflowApi.freeTier(force, account.userId).then(result => {
      if (!cancelled && !owner.aborted) setStatus(result.status)
    }).catch(error => {
      if (cancelled || owner.aborted) return
      setStatus(undefined)
      setReadError(channelFailure(error) ?? 'settings.echoflowAPIOfficialLogin.freeStatusFailed')
    }).finally(() => {
      if (!cancelled && !owner.aborted) setLoading(false)
    })
    return () => { cancelled = true }
  }, [account, busy, refresh, owner])

  const free = mainProvider('free', account, providers, activeId)
  const paid = mainProvider('paid', account, providers, activeId)
  const freeModel = useSettingsStore(state => channelModel(free, activeId, state))
  const paidModel = useSettingsStore(state => channelModel(paid, activeId, state))
  const paidModels = paid ? mainProviderModels(paid) : []
  const freeSetup = attempts.free?.userId === account.userId ? attempts.free : undefined
  const paidSetup = attempts.paid?.userId === account.userId ? attempts.paid : undefined
  // An unsuccessful status refresh may carry a previous allowance for older clients.
  const allowance = status?.enabled || !status?.message ? status : undefined
  const models = allowance?.freeModels ?? []
  const savedModels = free ? mainProviderModels(free) : []
  const exhausted = allowance?.remainingToday === 0 || status?.reason === 'quota_exhausted'
  const canPrepare = status?.signedIn && status.enabled && !exhausted && (status.canPrepare ?? status.ready)
  const statusIssue = status?.reason && Object.hasOwn(setupMessages, status.reason) ? setupMessages[status.reason] : undefined
  const warning = readError ?? (exhausted ? 'echoflowsihub.freeExhausted'
    : !canPrepare && statusIssue ? statusIssue
      : status?.signedIn && (!status.enabled || (!models.length && status.ready))
        ? 'settings.echoflowAPIOfficialLogin.freeNoModels' : undefined)
  const actionsDisabled = busy || !!otherLoginActive
  const locked = actionsDisabled || loading
  const catalogLoaded = !error && hasLoadedProviders && !isLoading
  const binding: EchoFlowFreeSelection | undefined = free?.credentialSource?.kind === 'echoflow-main-free' ? {
    tokenId: free.credentialSource.tokenId, providerId: free.id, expectedRevision: free.editRevision,
  } : undefined
  const needsReplacement = freeSetup?.error
    ? freeSetup.error === 'echoflowsihub.modelUnavailable'
    : status?.ready && free && [free.models.main, freeModel].some(id => id && !models.includes(id))
  const retired = !warning && canPrepare && !freeSetup?.receipt && models.length > 0 && needsReplacement
  const freeError = warning ?? freeSetup?.error
  const configured = status?.ready && canPrepare && !freeError && free && !retired &&
    (!freeModel || savedModels.includes(freeModel))
  const ready = configured && !!freeModel && catalogLoaded
  const paidConfigured = paid && (!paidModel || paidModels.includes(paidModel)) && !paidSetup?.error
  const mayCreate = (!configured && canPrepare && !freeSetup?.receipt) || (!paidConfigured && !paidSetup?.receipt)

  return (
    <>
      <section aria-label={t('settings.echoflowAPIOfficialLogin.freeTier')} className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-medium">{t('settings.echoflowAPIOfficialLogin.freeTier')}</h4>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={14} strokeWidth={1.75} />}
            disabled={locked} onClick={() => setRefresh(value => value + 1)}>
            {t('settings.echoflowAPIOfficialLogin.freeRefresh')}
          </Button>
          {ready && models.some(id => !savedModels.includes(id)) &&
            <Button variant="secondary" size="sm" disabled={locked} onClick={() => onUseFree(binding, true)}>
              {t('echoflowsihub.syncModels')}
            </Button>}
        </div>
        {loading && !status && <span role="status">{t('common.loading')}</span>}
        {allowance && <div className="flex min-w-0 flex-col gap-1 text-xs leading-5 text-[var(--color-text-secondary)]">
          <div className="flex flex-wrap gap-x-3">
            {allowance.remainingToday !== undefined && <span>{t('settings.echoflowAPIOfficialLogin.freeRemaining', { remaining: String(allowance.remainingToday) })}</span>}
            {allowance.perDay !== undefined && <span>{t('settings.echoflowAPIOfficialLogin.freeDaily', { limit: String(allowance.perDay) })}</span>}
            {allowance.perMinute !== undefined && <span>{t('settings.echoflowAPIOfficialLogin.freeRpm', { limit: String(allowance.perMinute) })}</span>}
            {allowance.usedToday !== undefined && <span>{t('echoflowsihub.freeUsed', { count: allowance.usedToday })}</span>}
          </div>
          {!ready && models.length > 0 && <p className="[overflow-wrap:anywhere]">{t('settings.echoflowAPIOfficialLogin.freeModels', { models: models.join(' · ') })}</p>}
        </div>}
        {!retired && (freeError === 'settings.echoflowAPIOfficialLogin.freeNoModels'
          ? <p className="text-sm text-[var(--color-text-secondary)]">{t(freeError)}</p>
          : freeError && <p role="alert" className="text-sm text-[var(--color-error)]">{t(freeError)}</p>)}
        {retired && <>
          <p role="alert" className="text-sm text-[var(--color-error)]">{t('echoflowsihub.modelUnavailable')}</p>
          <SiHubModelReplacement models={models} busy={locked}
            onSave={model => onUseFree({ ...(freeSetup?.input ?? binding), model }, freeSetup?.syncOnly)} />
        </>}
        {configured && free && <MainModelActions key={free.id} use="free" account={account}
          provider={free} models={models.filter(id => savedModels.includes(id))} modelId={freeModel}
          busy={locked} onStart={onStart} />}
        {!configured && !retired && canPrepare && !warning && <div className="flex flex-wrap gap-2">
          <Button size="md" disabled={locked} aria-describedby={mayCreate ? consentId : undefined} onClick={() => onUseFree()}>
            {t(freeSetup?.error ? 'common.retry' : 'echoflowsihub.useFree')}
          </Button>
          {freeSetup?.error && <Button size="md" variant="ghost" disabled={locked}
            onClick={() => onCancelSetup('free')}>{t('common.cancel')}</Button>}
        </div>}
      </section>
      <section aria-label={t('echoflowsihub.paid')} className="flex min-w-0 flex-col gap-2 border-t border-[var(--color-border-separator)] pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">{t('echoflowsihub.paid')}</h4>
            {!paidConfigured && <p id={paidInfoId} className="text-xs leading-5 text-[var(--color-text-secondary)]">{t('echoflowsihub.paidBilling')}</p>}
          </div>
          {!paidConfigured && <Button variant="secondary" size="sm" disabled={actionsDisabled}
            aria-describedby={mayCreate ? paidInfoId + ' ' + consentId : paidInfoId} onClick={onUsePaid}>
            {t(paidSetup?.error ? 'common.retry' : 'echoflowsihub.payUse')}
          </Button>}
        </div>
        {paidSetup?.error && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-[var(--color-error)]">{t(paidSetup.error)}</p>
          <Button size="sm" variant="ghost" disabled={actionsDisabled}
            onClick={() => onCancelSetup('paid')}>{t('common.cancel')}</Button>
        </div>}
        {paidConfigured && paid && <MainModelActions key={paid.id} use="paid" account={account} provider={paid}
          models={paidModels} modelId={paidModel} busy={actionsDisabled} onStart={onStart} />}
      </section>
      {mayCreate && <p id={consentId} className="text-xs leading-5 text-[var(--color-text-secondary)]">{t('echoflowsihub.keyConsent')}</p>}
    </>
  )
}
