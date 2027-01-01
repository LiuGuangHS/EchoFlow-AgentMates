import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { connectionSignal } from '@/api/connectionLifetime'
import { echoflowApi, type EchoFlowCatalog, type EchoFlowSiHubStatus } from '@/api/echoflow'
import { Button } from '@/components/ui/Button'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import { channelFailure as failureMessage, channelModel, channelSelectionIssue, siHubSelection } from '@/lib/echoFlowChannels'
import { findSiHubProvider, needsSiHubLogin, siHubGrantExpectation, supportsSiHubSignIn } from '@/lib/providerModels'
import { startSiHubBrowserLogin, type SiHubLoginResult } from '@/lib/siHubBrowserLogin'
import { reloadProviderDefaults, useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { RuntimeSelection } from '@/types/runtime'
import { resolveEchoFlowSiHubFormat } from '../../../../src/shared/modelApiFormats'
import { EchoFlowChannels, type EchoFlowChannelProps } from './EchoFlowChannels'
import { SiHubModelActions, SiHubModelReplacement } from './SiHubModelActions'

type Props = Pick<EchoFlowChannelProps, 'account' | 'actions' | 'feedback' | 'busy' | 'currency' | 'onAddFromToken' | 'onChannelSaved'> & {
  onStart?: (selection: RuntimeSelection) => void
  otherLoginActive?: boolean
  onAuthorizing?: (active: boolean) => void
  onOAuthChange?: (status: EchoFlowSiHubStatus | null) => void
}

type Attempt = {
  id: string
  close: (cancel: boolean) => void
  retry?: () => void
  confirmation?: ReadIntent
}
type Identity = { subject: string; bindingId: string; grantId?: string | null }
type ReadIntent = {
  action: 'start' | 'switch' | 'reload' | 'unknown' | 'refresh' | 'default'
  expected?: Identity | { grantId: string }
  providerId?: string
  modelId?: string
}
type Feedback = {
  error?: TranslationKey
  notice?: TranslationKey
  switchError?: TranslationKey
  retry?: ReadIntent
}

const loginErrors = {
  failed: 'echoflowsihub.signInFailed',
  browser_unavailable: 'echoflowsihub.browserUnavailable',
  popup_blocked: 'echoflowsihub.popupBlocked',
  timeout: 'echoflowsihub.timeout',
  not_configured: 'echoflowsihub.notConfigured',
  handoff_not_configured: 'echoflowsihub.handoffNotConfigured',
  invalid_redirect_uri: 'echoflowsihub.invalidRedirect',
  no_models: 'echoflowsihub.noModels',
} as const

function supportedModels(models: EchoFlowCatalog['models']) {
  const supported = models.filter(model => model.id.trim() &&
    (model.protocol === 'anthropic_messages' || model.protocol === 'openai_responses'))
  return [...new Set(supported.map(model => model.id))]
}

function requiredModels(status: EchoFlowSiHubStatus | null, selected?: string) {
  if (!status?.loggedIn) return
  const models = status.availableModels
  if (status.requiresModelSelection || models?.length === 0 || (models && selected && !models.includes(selected))) {
    return models ?? []
  }
}

function confirmationFailure(retry: ReadIntent, error?: TranslationKey): Feedback {
  if (error) return { error, retry }
  if (retry.action === 'unknown') return { error: 'echoflowApiOfficialLogin.signInUnknown', retry }
  if (retry.action === 'default') return { error: 'echoflowsihub.defaultUnconfirmed', retry }
  return { error: 'echoflowsihub.confirmFailed', retry }
}

export function SiHubDedicatedLogin({ onStart, onOAuthChange, otherLoginActive, onAuthorizing, ...line }: Props) {
  const t = useTranslation()
  const feedbackId = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const host = getDesktopHost()
  const native = host.capabilities.echoFlowAccount
  const supported = supportsSiHubSignIn()
  const [owner] = useState(connectionSignal)
  const version = useRef(0)
  const attempt = useRef<Attempt>()
  const [pending, setPending] = useState<'opening' | 'waiting' | 'reopenFailed' | 'retry' | 'confirming' | 'rechecking'>()
  const [account, setAccount] = useState<EchoFlowSiHubStatus | null>(null)
  const [feedback, setFeedback] = useState<Feedback>({})
  const [busy, setBusy] = useState(false)
  const [fallbackModels, setFallbackModels] = useState<string[]>()
  // An unconfirmed read can temporarily remove the entire provider from the list.
  const [draft, setDraft] = useState<RuntimeSelection>()
  const { providers, activeId, hasLoadedProviders, isLoading, error } = useProviderStore()
  const provider = findSiHubProvider(providers, account, activeId)
  const model = useSettingsStore(state => channelModel(provider, activeId, state))
  const choosing = useSettingsStore(state => state.modelSelectionPending)
  const knownModels = account?.loggedIn ? account.availableModels : undefined
  const replacements = requiredModels(account, model) ?? fallbackModels
  const models = provider
    ? supportedModels(provider.credentialSource.models).filter(id => !knownModels || knownModels.includes(id))
    : []
  const available = !!provider && !!model && !!resolveEchoFlowSiHubFormat(provider.credentialSource, model)
  const staleCatalog = provider && provider.id === activeId && !model
  // After a switch, let the user explicitly start with the newly verified account.
  const blocked = feedback.error && feedback.error !== 'echoflowsihub.accountChanged'
  const ready = available && !blocked && !replacements && !feedback.retry &&
    !pending && !busy && hasLoadedProviders && !isLoading && !error
  const confirmed = ready && !channelSelectionIssue(provider, models, draft)
  const loggedIn = account?.loggedIn === true
  const actionsDisabled = busy || otherLoginActive || line.busy
  useLayoutEffect(() => {
    onAuthorizing?.(!!pending)
    return () => onAuthorizing?.(false)
  }, [pending, onAuthorizing])

  useEffect(() => {
    if (!supported) return
    const initial = ++version.current
    void echoflowApi.echoflowsihubStatus().then(status => {
      if (version.current === initial) setAccount(status)
    }).catch(error => {
      if (version.current !== initial) return
      setFeedback({
        error: failureMessage(error) ?? 'echoflowApiOfficialLogin.loadFailed',
        retry: { action: 'reload' },
      })
    })
    const browserListener = native ? host.echoFlow.onEchoFlowSiHubBrowserOpened?.(id => {
      if (attempt.current?.id === id) setPending(previous => previous === 'opening' ? 'waiting' : previous)
    }) : undefined
    const listener = native ? host.echoFlow.onEchoFlowSiHubSyncFailed?.(id => {
      const current = attempt.current
      if (!current || current.id !== id) return
      current.retry = () => {
        void host.echoFlow.checkLogin?.(id).catch(() => {
          if (attempt.current === current) setPending('retry')
        })
      }
      setPending('retry')
    }) : undefined
    return () => {
      version.current++
      const current = attempt.current
      attempt.current = undefined
      current?.close(true)
      void browserListener?.then(remove => remove()).catch(() => {})
      void listener?.then(remove => remove()).catch(() => {})
    }
  }, [native, supported])

  useEffect(() => {
    onOAuthChange?.(pending || busy || (account?.loggedIn && !confirmed) ? null : account)
  }, [account, busy, onOAuthChange, pending, confirmed])

  useLayoutEffect(() => {
    if (pending || busy || !restoreFocus.current) return
    anchor.current?.focus({ preventScroll: true })
    restoreFocus.current = false
  }, [pending, busy, account, feedback])

  if (!supported) return null

  const begin = () => {
    const request = ++version.current
    setBusy(true)
    setFeedback({})
    return () => !owner.aborted && request === version.current
  }

  // Both transports commit before returning. Retry only reads when the local
  // provider snapshot or the authenticated identity can't be confirmed.
  const readSaved = async (current: () => boolean, intent: ReadIntent, alreadyReloaded = false) => {
    let readFailure: TranslationKey | undefined
    const loaded = alreadyReloaded || await reloadProviderDefaults('echoflowsihub-app-oauth', intent.providerId).catch(error => {
      readFailure = failureMessage(error)
      return false
    })
    if (!current()) return
    let status: EchoFlowSiHubStatus
    try {
      status = await echoflowApi.echoflowsihubStatus()
    } catch (error) {
      if (current()) {
        setAccount(null)
        setFeedback(confirmationFailure(intent, failureMessage(error)))
      }
      return
    }
    if (!current()) return
    setAccount(status)
    if (status && !status.loggedIn && intent.action === 'reload') return
    if (!status?.loggedIn || !status.subject || !status.bindingId) {
      setFeedback(confirmationFailure(intent))
      return
    }

    const { subject, bindingId, grantId } = status
    const expected = intent.expected
    if (expected && ((grantId ?? null) !== (expected.grantId ?? null) ||
        ('subject' in expected && (subject !== expected.subject || bindingId !== expected.bindingId)))) {
      setFallbackModels(undefined)
      setDraft(undefined)
      setFeedback({ error: 'echoflowsihub.accountChanged' })
      return
    }
    // Bind subsequent read retries to the identity we have already seen.
    const retry = { ...intent, expected: { subject, bindingId, grantId } }
    const state = useProviderStore.getState()
    const saved = findSiHubProvider(state.providers, status, state.activeId)
    const settings = useSettingsStore.getState()
    const selected = channelModel(saved, state.activeId, settings)
    if (requiredModels(status)) {
      setFallbackModels(undefined)
      return
    }
    // The host can already have accepted a replacement while the local list is stale.
    // Keep the original choice for a read-only retry instead of offering a second save.
    if (!loaded || state.isLoading || state.error || !state.hasLoadedProviders || !saved || !selected ||
        (status.availableModels && !status.availableModels.includes(selected)) ||
        (state.activeId === saved.id && settings.modelCatalogProviderId !== saved.id)) {
      setFeedback(confirmationFailure(retry, readFailure))
      return
    }

    if (!resolveEchoFlowSiHubFormat(saved.credentialSource, selected)) {
      const choices = status.availableModels ?? supportedModels(saved.credentialSource.models)
      if (choices.length) {
        setFallbackModels(choices)
      } else {
        setFeedback(confirmationFailure(retry))
      }
      return
    }
    if ((intent.modelId && selected !== intent.modelId) ||
        (intent.action === 'default' && (state.activeId !== saved.id || saved.id !== intent.providerId))) {
      setFeedback(confirmationFailure(retry))
      return
    }
    setFallbackModels(undefined)
    if (intent.action === 'start') return siHubSelection(saved, selected)
    if (intent.action === 'default') setFeedback({ notice: 'echoflowsihub.defaultSaved' })
    if (intent.action === 'unknown') setFeedback({ notice: 'echoflowApiOfficialLogin.signInUnknown' })
  }

  const recheckChangedAccount = async (current: () => boolean) => {
    setDraft(undefined)
    setFallbackModels(undefined)
    await readSaved(current, { action: 'reload' })
    if (current()) setFeedback(previous => ({ error: 'echoflowsihub.accountChanged', ...previous }))
  }

  const retryRead = async (intent: ReadIntent) => {
    if (actionsDisabled || choosing) return
    const current = begin()
    if (intent.action === 'start') setPending('rechecking')
    const selection = await readSaved(current, intent)
    if (!current()) return
    setPending(undefined)
    setBusy(false)
    if (selection) {
      line.onChannelSaved?.('oauth')
      onStart?.(selection)
    }
  }

  const cancel = () => {
    const login = attempt.current
    if (login?.confirmation) {
      // The grant is already committed. Stop automatic navigation, but
      // finish reading the account so the user can still sign out.
      login.confirmation.action = 'reload'
      login.close(!native)
      attempt.current = undefined
      restoreFocus.current = true
      setPending(undefined)
      setBusy(false)
      return
    }
    version.current++
    attempt.current = undefined
    login?.close(true)
    restoreFocus.current = true
    setBusy(false)
    setPending(undefined)
  }

  const waitingForBrowser = pending === 'waiting' || pending === 'reopenFailed'
  const reopenBrowser = async () => {
    const login = attempt.current
    if (!login || !waitingForBrowser || !host.echoFlow.reopenLoginBrowser) return
    setPending('opening')
    const opened = await host.echoFlow.reopenLoginBrowser(login.id).catch(() => false)
    if (attempt.current !== login) return
    setPending(previous => previous === 'opening' ? (opened ? 'waiting' : 'reopenFailed') : previous)
  }

  const signIn = async () => {
    if (actionsDisabled || attempt.current) return
    const current = begin()
    const id = crypto.randomUUID()
    const login: Attempt = {
      id, close: cancel => {
        if (cancel) void host.echoFlow.cancelLogin(id).catch(() => {})
      },
    }
    attempt.current = login
    setPending(native && host.echoFlow.onEchoFlowSiHubBrowserOpened ? 'opening' : 'waiting')
    let result: SiHubLoginResult
    try {
      if (native) {
        result = await host.echoFlow.openLogin('echoflowsihub', id, null)
      } else {
        const browser = startSiHubBrowserLogin(retry => {
          if (!current()) return
          login.retry = retry
          setPending('retry')
        })
        login.close = browser.close
        result = await browser.result
      }
    } catch {
      result = 'failed'
    }
    if (!current()) return
    let selection: RuntimeSelection | undefined
    const receipt = typeof result === 'object' ? result : undefined
    if (typeof result === 'object' || result === 'authenticated' || result === 'unknown') {
      setPending('confirming')
      setAccount(null)
      setDraft(undefined)
      setFallbackModels(undefined)
      const action = result === 'unknown' ? 'unknown' : loggedIn ? 'switch' : 'start'
      login.confirmation = { action, expected: receipt && { grantId: receipt.grantId } }
      selection = await readSaved(current, login.confirmation)
    } else if (result === 'cancelled') {
      setFeedback({ notice: 'echoflowsihub.cancelled' })
    } else if (account?.loggedIn && account.bindingId) {
      const expected = { subject: account.subject, bindingId: account.bindingId, grantId: account.grantId }
      await readSaved(current, { action: 'reload', expected })
      if (current()) setFeedback(previous => ({ ...previous, switchError: loginErrors[result] }))
    } else {
      setFeedback({ error: loginErrors[result] })
    }
    if (!current()) return
    attempt.current = undefined
    login.close(!receipt && result !== 'authenticated')
    restoreFocus.current = true
    setPending(undefined)
    setBusy(false)
    if (selection) {
      line.onChannelSaved?.('oauth')
      onStart?.(selection)
    }
  }

  const logout = async () => {
    const current = begin()
    try {
      if (!account?.loggedIn || !account.bindingId) throw new Error('Unconfirmed account')
      const { subject, bindingId } = account
      const { revoked } = await echoflowApi.echoflowsihubLogout({ subject, bindingId, grantId: siHubGrantExpectation(account) })
      if (!current()) return
      setAccount({ loggedIn: false })
      setDraft(undefined)
      setFallbackModels(undefined)
      if (!revoked) setFeedback({ notice: 'echoflowsihub.localLogout' })
      restoreFocus.current = true
    } catch (error) {
      if (!current()) return
      const message = failureMessage(error)
      if (message === 'echoflowsihub.accountChanged') await recheckChangedAccount(current)
      else setFeedback({ error: message ?? 'echoflowApiOfficialLogin.disconnectFailed' })
    } finally {
      if (current()) setBusy(false)
    }
  }

  // Older hosts report retirement on a write and expose the choices only via /models.
  const recheckCatalog = async (current: () => boolean, unavailable: boolean, fallback: TranslationKey) => {
    if (!account?.loggedIn || !account.bindingId) return
    const { subject, bindingId, grantId } = account
    try {
      const status = await echoflowApi.echoflowsihubStatus()
      if (!current()) return
      setAccount(status)
      if (!status.loggedIn || status.subject !== subject || status.bindingId !== bindingId || status.grantId !== grantId) {
        setFallbackModels(undefined)
        setDraft(undefined)
        setFeedback({ error: status.loggedIn ? 'echoflowsihub.accountChanged' : 'echoflowsihub.loginRequired' })
        return
      }
      if (requiredModels(status, model)) {
        setFallbackModels(undefined)
        return
      }
      if (unavailable) {
        const choices = status.availableModels ?? supportedModels((await echoflowApi.channel({
          kind: 'oauth', subject, bindingId, grantId: siHubGrantExpectation(status),
        })).models)
        if (current()) setFallbackModels(choices)
        return
      }
    } catch (error) {
      if (!current()) return
      setFeedback({ error: failureMessage(error) ?? fallback })
      return
    }
    setFeedback({ error: fallback })
  }

  const refresh = async (replacement?: string) => {
    if (!account?.loggedIn || !account.bindingId || actionsDisabled) return
    const { subject, bindingId } = account
    const source = { kind: 'oauth', subject, bindingId, grantId: siHubGrantExpectation(account) } as const
    const current = begin()
    try {
      if (replacement) {
        const target = account.supportsProviderTarget
          ? { providerId: provider?.id ?? null, expectedRevision: provider?.editRevision }
          : undefined
        await echoflowApi.channel(source, { model: replacement, ...target })
        if (!current()) return
        setDraft(undefined)
        setFallbackModels(undefined)
      } else {
        await echoflowApi.echoflowsihubSync(subject, bindingId, source.grantId)
      }
      if (current()) await readSaved(current, { action: 'refresh', expected: source, modelId: replacement })
    } catch (error) {
      if (!current()) return
      const message = failureMessage(error)
      if (message === 'echoflowsihub.accountChanged') {
        await recheckChangedAccount(current)
      } else if (message === 'echoflowsihub.noModels') {
        // The channel has a newer empty catalog than the previous status read.
        setAccount({ ...account, requiresModelSelection: true, availableModels: [] })
        setFallbackModels(undefined)
      } else if (message && message !== 'echoflowsihub.modelUnavailable') {
        setFeedback({ error: message })
      } else {
        await recheckCatalog(current, message === 'echoflowsihub.modelUnavailable',
          replacement ? 'echoflowsihub.saveFailed' : 'echoflowsihub.catalogFailed')
      }
    } finally {
      if (current()) setBusy(false)
    }
  }

  const setDefault = async (modelId: string) => {
    if (actionsDisabled || !ready || !provider || !resolveEchoFlowSiHubFormat(provider.credentialSource, modelId)) return
    const current = begin()
    const bound = () => current() && useProviderStore.getState().providers.includes(provider)
    const intent: ReadIntent = { action: 'default', expected: provider.credentialSource, providerId: provider.id, modelId }
    let accepted = false
    try {
      const status = await echoflowApi.echoflowsihubStatus()
      if (!current()) return
      setAccount(status)
      if (needsSiHubLogin(provider.credentialSource, status)) {
        setDraft(undefined)
        setFeedback({ error: 'echoflowsihub.accountChanged', retry: { action: 'reload' } })
        return
      }
      if (requiredModels(status, model) || requiredModels(status, modelId)) return
      if (!bound()) {
        setFeedback({ error: 'echoflowsihub.providerConflict', retry: { action: 'reload' } })
        return
      }
      await useProviderStore.getState().activateProvider(provider.id, {
        selectModelId: modelId, expectedGrantId: provider.credentialSource.grantId ?? null, expectedRevision: provider.editRevision,
        isCurrent: bound, onAccepted: () => { accepted = true },
      })
      if (!current()) return
      if (accepted) await readSaved(current, intent, true)
      else setFeedback(confirmationFailure(intent))
    } catch (error) {
      if (!current()) return
      const message = failureMessage(error)
      if (accepted && !useProviderStore.getState().providers.some(saved => saved.id === provider.id)) {
        setFeedback(confirmationFailure(intent))
      } else if (message === 'echoflowsihub.accountChanged') {
        await recheckChangedAccount(current)
      } else if (message === 'echoflowsihub.modelUnavailable') {
        await recheckCatalog(current, true, 'echoflowsihub.catalogFailed')
      } else if (message || !accepted) {
        setFeedback({ error: message ?? 'model.configurationApplyFailed', retry: { action: 'reload' } })
      } else {
        setFeedback(confirmationFailure(intent))
      }
    } finally {
      if (current()) setBusy(false)
    }
  }

  const statusText = pending === 'retry' ? 'echoflowsihub.syncFailed'
    : pending === 'opening' ? 'echoflowsihub.openingBrowser'
    : pending === 'reopenFailed' ? 'echoflowsihub.reopenFailed'
    : pending === 'waiting' ? 'echoflowsihub.waiting' : 'echoflowsihub.confirming'
  const emptyCatalog = (knownModels ?? fallbackModels)?.length === 0
  const replacementWarning = replacements && (emptyCatalog ? 'echoflowsihub.noModels' : 'echoflowsihub.modelUnavailable')
  const warning = feedback.error ?? replacementWarning ?? feedback.switchError ?? (loggedIn && !pending && !busy && !choosing && !isLoading && !ready
    ? staleCatalog || error || !hasLoadedProviders ? 'echoflowsihub.confirmFailed' : 'echoflowsihub.modelUnavailable'
    : undefined)
  const notice = feedback.notice === 'echoflowsihub.defaultSaved' && (!confirmed || activeId !== provider?.id)
    ? undefined : feedback.notice
  const retry = feedback.retry ?? (loggedIn && !replacements && (staleCatalog || error) ? { action: 'reload' } as const : undefined)

  return (
    <EchoFlowChannels {...line} onStart={onStart} endpoint="dedicated" busy={actionsDisabled}
      oauth={account} ready={confirmed && !warning} refreshingRef={loggedIn ? anchor : undefined}
      refresh={loggedIn && !pending ? () => refresh() : undefined}
      login={!loggedIn && !pending && <Button ref={anchor} size="md" onClick={() => void signIn()} disabled={actionsDisabled}
        aria-describedby={warning ? feedbackId : undefined} icon={<ExternalLink size={14} strokeWidth={1.75} />}>
        {t('echoflowsihub.signIn')}
      </Button>}
      actions={<>
        {loggedIn && <>
          <Button size="sm" variant="secondary" disabled={actionsDisabled} onClick={() => void signIn()}>{t('echoflowsihub.switchAccount')}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>{t('echoflowsihub.logout')}</Button>
          <p className="w-full text-xs">{t('echoflowsihub.logoutHint')}</p>
        </>}
        {line.actions}
      </>}
      feedback={line.feedback}>
      {pending && <div className="flex flex-wrap items-center gap-2" onKeyDown={event => {
        if (event.key === 'Escape') cancel()
      }}>
        <span role={pending === 'reopenFailed' ? 'alert' : 'status'} className="min-w-0 flex-1 basis-44 text-[13px]">{t(statusText)}</span>
        {waitingForBrowser && native && host.echoFlow.reopenLoginBrowser &&
          <Button size="md" variant="secondary" icon={<ExternalLink size={14} strokeWidth={1.75} />}
            onClick={() => void reopenBrowser()}>{t('echoflowsihub.reopenBrowser')}</Button>}
        {pending === 'retry' && <Button size="md" disabled={otherLoginActive || line.busy} onClick={() => {
          setPending('confirming')
          attempt.current?.retry?.()
        }}>{t('common.retry')}</Button>}
        {pending !== 'rechecking' && <Button autoFocus size="md" variant="secondary" onClick={cancel}>{t('common.cancel')}</Button>}
      </div>}
      {warning && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" id={feedbackId} className="min-w-0 flex-1 basis-48 text-[13px] text-[var(--color-error)]">{t(warning)}</p>
        {retry && <Button size="md" variant="secondary" disabled={actionsDisabled || choosing} aria-describedby={feedbackId}
          onClick={() => void retryRead(retry)}>{t('common.retry')}</Button>}
      </div>}
      {notice && <p role="status" className="text-[13px] text-[var(--color-text-secondary)]">{t(notice)}</p>}
      {!pending && !loggedIn && <p className="text-xs leading-5 text-[var(--color-text-tertiary)]">{t('echoflowsihub.permissions')}</p>}
      {!pending && loggedIn && !feedback.retry && !!replacements?.length && <SiHubModelReplacement
        key={JSON.stringify([account.subject, account.bindingId, account.grantId, provider?.id, provider?.editRevision, replacements])}
        models={replacements} busy={actionsDisabled} onSave={id => void refresh(id)} />}
      {ready && provider && <SiHubModelActions
        billing="echoflowsihub.billing" models={models} adjustment={{ value: draft, onChange: setDraft }}
        provider={provider} modelId={model} busy={actionsDisabled} isDefault={activeId === provider.id}
        onStart={selection => onStart?.(selection)} onDefault={id => void setDefault(id)} />}
    </EchoFlowChannels>
  )
}
