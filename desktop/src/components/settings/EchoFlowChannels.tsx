import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Boxes, ChevronsUpDown, Ellipsis, ExternalLink, KeyRound, Layers, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import {
  echoflowApi, ECHOFLOW_BASE_URLS, type EchoFlowAccount, type EchoFlowCatalog, type EchoFlowChannelSource,
  type EchoFlowEndpoint, type EchoFlowSiHubStatus, type EchoFlowTokenOption, type EchoFlowTokenSource,
} from '@/api/echoflow'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { SearchField } from '@/components/ui/SearchField'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import { MainStationKeyEditor } from './MainStationKeyEditor'
import { connectionSignal } from '@/api/connectionLifetime'
import { boundProvider, channelFailure, channelFormat, isStationKey, mainKeyTarget, siHubSelection, stationKeyLabel, tokenIssue } from '@/lib/echoFlowChannels'
import { resolveProviderSlotModelId } from '@/lib/runtimeSelection'
import type { RuntimeSelection } from '@/types/runtime'
import { publicAssetPath } from '@/lib/publicAsset'
import { needsSiHubLogin, siHubGrantExpectation } from '@/lib/providerModels'
import { reloadProviderDefaults, useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ApiFormat, SavedProvider } from '@/types/provider'

type Choice = {
  id: string
  source: EchoFlowChannelSource
  label: string
  group: string
  token?: EchoFlowTokenOption
  refreshedAt?: number
  provider?: SavedProvider
  supportsProviderTarget?: boolean
  bindings?: SavedProvider[]
  keyUnavailable?: boolean
  issue?: string
}

export type EchoFlowChannelProps = {
  children?: ReactNode
  ready?: boolean
  refreshingRef?: RefObject<HTMLButtonElement>
  endpoint: EchoFlowEndpoint
  account?: EchoFlowAccount | null
  oauth?: EchoFlowSiHubStatus | null
  summary?: string
  login?: ReactNode
  actions?: ReactNode
  feedback?: ReactNode
  busy: boolean
  refresh?: () => void | Promise<void>
  createToken?: (name: string) => Promise<boolean>
  onUseFreeToken?: (tokenId: string) => void
  onStart?: (selection: RuntimeSelection) => void
  onAddFromToken?: (token: EchoFlowTokenSource) => void
  onChannelSaved?: (kind: EchoFlowChannelSource['kind']) => void
  currency: Intl.NumberFormat
}

function sourceId(source: EchoFlowChannelSource) {
  if (source.kind === 'personal') return 'personal:' + source.id
  if (source.kind === 'oauth') return JSON.stringify([source.kind, source.subject, source.bindingId, source.grantId])
  return JSON.stringify([source.kind, source.endpoint, source.userId, source.id])
}

function sourceMatches(provider: SavedProvider, source: EchoFlowChannelSource) {
  const saved = provider.credentialSource
  if (source.kind === 'oauth') {
    return saved?.kind === 'echoflowsihub-app-oauth' && saved.subject === source.subject && saved.bindingId === source.bindingId && (saved.grantId ?? null) === (source.grantId ?? null)
  }
  if (saved?.kind !== 'echoflow-token' || !isStationKey(provider) || saved.tokenId !== source.id) return false
  if (source.kind === 'personal') {
    return saved.personal === true && saved.endpoint === 'dedicated' && saved.accountId === undefined
  }
  return !saved.personal && saved.endpoint === source.endpoint && saved.accountId === source.userId
}

const formatLabels: Record<ApiFormat, TranslationKey> = {
  anthropic: 'settings.providers.apiFormatAnthropic',
  openai_responses: 'settings.providers.apiFormatOpenaiResponses',
  openai_chat: 'settings.providers.apiFormatOpenaiChat',
  gemini: 'settings.providers.apiFormatGemini',
  google_vertex: 'settings.providers.apiFormatGoogleVertex',
  azure_openai: 'settings.providers.apiFormatAzureOpenai',
  bedrock_converse: 'settings.providers.apiFormatBedrockConverse',
}

function validCatalog(result: EchoFlowCatalog) {
  const models = new Map<string, EchoFlowCatalog['models'][number]>()
  for (const model of result.models) {
    if (!model.id.trim()) continue
    const previous = models.get(model.id)
    if (previous && previous.protocol !== model.protocol) return
    models.set(model.id, model)
  }
  if (models.size) return { ...result, models: [...models.values()] }
}

type SavedChannel = {
  providerId?: string
  model: string
  format: ApiFormat
  group?: string
}

/** An accepted save may outlive the request that initiated it. Only repeat the reads. */
async function confirmChannel(choice: Choice, receipt: SavedChannel) {
  const { source, provider } = choice
  if (provider && receipt.providerId && receipt.providerId !== provider.id) return false
  const state = useProviderStore.getState()
  // Saving an OAuth channel also commits the selected model, even when the main slot is unchanged.
  const selectsDefault = provider && state.activeId === provider.id &&
    (source.kind === 'oauth' || provider.models.main !== receipt.model)
  if (selectsDefault) {
    if (!await reloadProviderDefaults(provider.credentialSource?.kind, provider.id)) return false
  } else {
    await state.fetchProviders()
  }
  if (source.kind === 'account') {
    const { accounts, account } = await echoflowApi.getAccounts()
    const owner = accounts ? accounts[source.endpoint] : account
    const token = owner?.tokens?.find(entry => entry.id === source.id)
    if (!owner || owner.userId !== source.userId || owner.live === false ||
        !token || tokenIssue(token) || token.keyPreview !== choice.token?.keyPreview) return false
  }
  const status = source.kind === 'oauth' ? await echoflowApi.echoflowsihubStatus() : undefined
  const { providers, hasLoadedProviders, isLoading, error, activeId } = useProviderStore.getState()
  if (isLoading || error || !hasLoadedProviders) return false
  if (selectsDefault && activeId === provider.id) {
    const settings = useSettingsStore.getState()
    if (settings.modelCatalogProviderId !== provider.id || settings.currentModel?.id !== receipt.model) return false
  }
  const target = receipt.providerId ?? provider?.id
  const matches = providers.filter(item => (!target || item.id === target) && sourceMatches(item, source))
  const saved = matches[0]
  return !!saved && matches.length === 1 && saved.models.main === receipt.model &&
    saved.apiFormat === receipt.format && !needsSiHubLogin(saved.credentialSource, status) &&
    (!status?.loggedIn || !status.availableModels || status.availableModels.includes(receipt.model))
}

function EchoFlowModelDialog({ choices, draft, setDraft, busy, close, verified, saved }: {
  choices: Choice[]
  draft: EchoFlowChannelSource
  setDraft: (source: EchoFlowChannelSource) => void
  busy: boolean
  close: () => void
  verified: (token: EchoFlowTokenOption, group?: string) => void
  saved: (choice: Choice, group?: string) => void
}) {
  const t = useTranslation()
  const [catalog, setCatalog] = useState<EchoFlowCatalog & { choice: Choice }>()
  const [model, setModel] = useState('')
  const [filter, setFilter] = useState('')
  const [manual, setManual] = useState<ApiFormat | ''>('')
  const [error, setError] = useState<TranslationKey>()
  const [saving, setSaving] = useState(false)
  const [receipt, setReceipt] = useState<SavedChannel>()
  const [owner] = useState(connectionSignal)
  const [retry, setRetry] = useState(0)
  const version = useRef(0)
  const id = sourceId(draft)
  const choice = choices.find(entry => entry.id === id)
  const issue = choice ? choice.issue : t('echoflowsihub.unavailable')
  const source = busy || issue ? undefined : draft
  const current = choice?.provider
  const loadingProviders = useProviderStore(state => state.isLoading)
  const providersLoaded = useProviderStore(state => state.hasLoadedProviders && !state.error) && !loadingProviders
  const original = catalog?.choice.provider
  const previous = original?.models.main
  // A new mapping or a different active row for the same Key needs a fresh choice.
  const conflict = catalog && !saving && !receipt &&
    (original?.id !== current?.id || original?.editRevision !== current?.editRevision)
  const problem = conflict ? 'echoflowsihub.providerConflict' : error
  const accountGroup = source?.kind === 'account' ? choice?.token?.group : undefined
  // Invalidate the old model before the new credential's controls can receive input.
  useLayoutEffect(() => {
    const request = ++version.current
    setCatalog(undefined)
    setReceipt(undefined)
    setModel('')
    setFilter('')
    setManual('')
    setError(undefined)
    if (!source || !choice) return
    void echoflowApi.channel(source).then(result => {
      if (request !== version.current) return
      const next = validCatalog(result)
      if (!next) {
        setError('echoflowsihub.catalogFailed')
        return
      }
      const token = choice.token
      setCatalog({ ...next, choice })
      // Verification itself updates the local key, even when the channel draft is cancelled.
      if (source.kind === 'personal' && token && token.group !== next.group) verified(token, next.group)
      const initial = choice.provider?.models.main
      if (initial && next.models.some(item => item.id === initial)) {
        setModel(initial)
        setManual(choice.provider?.apiFormat ?? '')
      }
    }).catch(error => {
      if (request === version.current) setError(channelFailure(error) ?? 'echoflowsihub.catalogFailed')
    })
    return () => { version.current++ }
  }, [source, choice?.refreshedAt, choice?.token?.keyPreview, accountGroup, choice?.token?.automatic,
    retry, verified])

  const selected = catalog?.models.find(item => item.id === model)
  const needsFormat = selected && selected.protocol === undefined && source?.kind !== 'oauth'
  const detected = selected?.protocol && source ? channelFormat(selected.protocol, source) : undefined
  const format = needsFormat ? manual : detected
  const missingPrevious = !model && previous && catalog && !catalog.models.some(item => item.id === previous)
  const modelHint = missingPrevious ? [previous, t('echoflowsihub.unavailable')].join(' · ')
    : detected && t(formatLabels[detected])
  const groupHint = source?.kind === 'personal' && catalog && catalog.choice.token?.group !== catalog.group
    ? <>{catalog.choice.token?.group || t('echoflowsihub.unknown')} → <span>{catalog.group || t('echoflowsihub.unknown')}</span></>
    : undefined
  const visible = catalog?.models.filter(item => item.id.toLowerCase().includes(filter.trim().toLowerCase())) ?? []
  const options = choices.map(entry => ({
    value: entry.id,
    label: [entry.group, entry.source.kind === 'personal' && t('echoflowsihub.personal'), entry.label, entry.issue].filter(Boolean).join(' · '),
    disabled: !!entry.issue,
  }))
  if (!choice) options.unshift({ value: '', label: t('echoflowsihub.unavailable'), disabled: true })
  const canSave = providersLoaded && !!source && !!selected && !!format && !problem && !saving && !receipt
  const save = async () => {
    if (!source || !choice || !catalog || !selected || !format || saving || owner.aborted) return
    const request = version.current
    let accepted = receipt
    setSaving(true)
    try {
      const legacy = source.kind === 'account' && source.endpoint === 'main' ? mainKeyTarget(catalog) : undefined
      if (!accepted) {
        if (!canSave) return
        const canPin = catalog.choice.supportsProviderTarget || catalog.supportsProviderTarget
        const target = original?.editRevision
          ? { providerId: original.id, expectedRevision: original.editRevision }
          : !original && canPin ? legacy ?? { providerId: null } : undefined
        const result = await echoflowApi.channel(source, {
          model: selected.id, apiFormat: format, group: catalog.group, ...target,
        })
        if (owner.aborted) return
        accepted = { providerId: result.id, model: selected.id, format, group: result.group ?? catalog.group }
        if (request === version.current) setReceipt(accepted)
      }
      const confirmed = (!legacy || legacy.providerId === accepted.providerId) && await confirmChannel(catalog.choice, accepted)
      if (owner.aborted || request !== version.current) return
      if (!confirmed) setError('echoflowsihub.confirmFailed')
      else saved(catalog.choice, accepted.group)
    } catch (error) {
      if (!owner.aborted && request === version.current) {
        setError(accepted ? 'echoflowsihub.confirmFailed' : channelFailure(error) ?? 'echoflowsihub.saveFailed')
      }
    } finally {
      setSaving(false)
    }
  }
  return (
    <ActionDialog open onClose={close} title={t('echoflowsihub.configure')} width={530}
      actions={[
        { label: t('common.cancel'), onClick: close },
        { label: t('common.save'), onClick: save, variant: 'primary', loading: saving,
          disabled: !canSave },
      ]}
      body={<div className="flex min-w-0 flex-col gap-4">
        <SelectField label={t('echoflowsihub.credential')} value={choice?.id ?? ''} disabled={saving || busy}
          options={options} hint={groupHint} error={issue || (problem && t(problem))} onChange={nextId => {
            const next = choices.find(entry => entry.id === nextId)
            if (next && !next.issue) setDraft(next.source)
          }} />
        {source && problem && <Button size="sm" variant="secondary" disabled={saving}
          onClick={receipt ? save : async () => {
            if (!conflict && problem === 'echoflowsihub.providerConflict') await useProviderStore.getState().fetchProviders()
            if (!owner.aborted) setRetry(value => value + 1)
          }}>
          {t(receipt ? 'common.retry' : 'echoflowApiOfficialLogin.refresh')}
        </Button>}
        {source && !problem && !providersLoaded && !loadingProviders && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-[var(--color-error)]">{t('echoflowsihub.confirmFailed')}</p>
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => void useProviderStore.getState().fetchProviders()}>
            {t('common.retry')}
          </Button>
        </div>}
        {!issue && !problem && (!catalog || !source || loadingProviders) && <p role="status">{t('common.loading')}</p>}
        {source && catalog && !problem && <>
          {catalog.group && catalog.group !== choice?.group && <p className="break-words text-sm">{catalog.group}</p>}
          <SearchField label={t('echoflowsihub.searchModels')} placeholder={t('echoflowsihub.searchModels')}
            disabled={saving} clearable={!saving} clearLabel={t('common.clearSearch')} value={filter} onChange={value => {
              setFilter(value)
              if (!model.toLowerCase().includes(value.trim().toLowerCase())) {
                setModel('')
                setManual('')
              }
            }} />
          {!visible.length && <p role="status" className="text-sm">{t('echoflowsihub.noResults')}</p>}
          <SelectField label={t('echoflowsihub.model')} value={model} disabled={saving || !visible.length}
            error={selected && !needsFormat && !format ? t('echoflowsihub.unavailable') : undefined}
            hint={modelHint}
            onChange={next => {
              setModel(next)
              setManual('')
            }}
            options={[{ label: t('echoflowsihub.choose'), value: '' }, ...visible.map(item => ({ label: item.id, value: item.id }))]} />
          {needsFormat && <SelectField<ApiFormat | ''> label={t('settings.providers.apiFormat')} value={manual} onChange={setManual} disabled={saving}
            options={[
              { label: t('echoflowsihub.choose'), value: '' },
              { label: t(formatLabels.anthropic), value: 'anthropic' },
              { label: t(formatLabels.openai_responses), value: 'openai_responses' },
              { label: t(formatLabels.openai_chat), value: 'openai_chat' },
            ]} />}
          <p className="break-words text-sm text-[var(--color-text-secondary)]">{current ? t('echoflowsihub.updateChannel', { name: current.name }) : t('echoflowsihub.newChannel')}</p>
        </>}
      </div>} />
  )
}

type CredentialEdit =
  | { action: 'add' }
  | { action: 'rename' | 'remove'; token: EchoFlowTokenOption }

function CredentialDialog({ edit, dedicated, busy, createToken, close, changed }: {
  edit: CredentialEdit
  dedicated: boolean
  busy: boolean
  createToken: EchoFlowChannelProps['createToken']
  close: () => void
  changed: (key?: EchoFlowTokenOption) => void
}) {
  const t = useTranslation()
  const [alias, setAlias] = useState(edit.action === 'rename' ? edit.token.name : dedicated ? '' : t('echoflowsihub.selfTokenDefaultName'))
  const [secret, setSecret] = useState('')
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const { providers, activeId, isLoading, error, hasLoadedProviders, fetchProviders } = useProviderStore()
  const removing = edit.action === 'remove'
  const addingKey = dedicated && edit.action === 'add'
  const keyValue = secret.trim()
  const invalidKey = addingKey && /[*•…\s]|\.{3}|^sk-$/i.test(keyValue)
  const failure = failed || invalidKey ? t(dedicated ? 'echoflowsihub.keyFailed' : 'echoflowApiOfficialLogin.createTokenFailed') : undefined
  const linked = removing
    ? providers.filter(provider => sourceMatches(provider, { kind: 'personal', id: edit.token.id }))
    : []
  const active = linked.some(provider => provider.id === activeId)
  const title = removing ? t('echoflowsihub.remove') : edit.action === 'rename'
    ? t('common.rename') : dedicated ? t('echoflowsihub.addKey') : t('echoflowApiOfficialLogin.createToken')
  const name = alias.trim()
  const needsProviders = !hasLoadedProviders || !!error
  const invalid = removing
    ? active || isLoading || needsProviders
    : !name || (edit.action === 'rename' && name === edit.token.name) || (addingKey && !keyValue) || invalidKey
  const submit = async () => {
    if (pending || busy || invalid) return
    setPending(true)
    setFailed(false)
    try {
      if (!dedicated) {
        // The main account line owns the gateway reason and a failed
        // issuance needs a list check before the user can try it again.
        if (await createToken?.(name)) changed()
        else close()
        return
      }
      const { key } = await echoflowApi.changePersonalKey(edit.action === 'add'
        ? { action: 'add', key: keyValue, name }
        : edit.action === 'rename' ? { action: 'rename', id: edit.token.id, name } : { action: 'remove', id: edit.token.id })
      changed(key)
      if (removing) void fetchProviders()
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <ActionDialog open onClose={close} title={title}
      body={<div className="flex flex-col gap-3 break-words text-sm">
        {removing ? <>
          <p>{t('echoflowsihub.removeHint', { name: [edit.token.name, edit.token.keyPreview].filter(Boolean).join(' · ') })}</p>
          {linked.length > 0 && <ul className="list-disc pl-5">
            {linked.map(provider => <li key={provider.id}>{provider.name}</li>)}
          </ul>}
          {active && <p role="alert">{t('echoflowsihub.active')}</p>}
          {isLoading && <p role="status">{t('common.loading')}</p>}
          {needsProviders && !isLoading && <>
            <p role="alert">{t('echoflowsihub.unavailable')}</p>
            <Button variant="secondary" size="sm" onClick={() => void fetchProviders()}>{t('common.retry')}</Button>
          </>}
        </> : <Input label={t('echoflowsihub.name')} value={alias} disabled={pending} maxLength={64}
          hint={edit.action === 'rename' ? edit.token.keyPreview : undefined}
          error={addingKey ? undefined : failure}
          onChange={event => {
            setAlias(event.target.value)
            setFailed(false)
          }} />}
        {edit.action === 'add' && (dedicated
          ? <Input label={t('echoflowsihub.personal')} type="password" autoComplete="off" value={secret} disabled={pending}
              error={failure} onChange={event => {
                setSecret(event.target.value)
                setFailed(false)
              }} />
          : <p>{t('echoflowsihub.createHint')}</p>)}
        {removing && failure && <p role="alert" className="text-[var(--color-error)]">{failure}</p>}
      </div>}
      actions={[
        { label: t('common.cancel'), onClick: close },
        { label: title, variant: removing ? 'danger' : 'primary', onClick: submit, loading: pending, disabled: busy || invalid },
      ]} />
  )
}

export function EchoFlowChannels({
  endpoint, account, oauth, summary, login, actions, feedback, busy, refresh, createToken,
  onUseFreeToken, onStart, onAddFromToken, onChannelSaved, currency, children, ready, refreshingRef,
}: EchoFlowChannelProps) {
  const t = useTranslation()
  const dedicated = endpoint === 'dedicated'
  const connected = ready ?? (dedicated ? !!oauth?.loggedIn : !!account && account.live !== false)
  const name = dedicated ? t('echoflowsihub.expressName') : t('echoflowsihub.main')
  const logoSrc = publicAssetPath('echoflowsihub-logo.png')
  const title = useId()
  const panelId = useId()
  const manageButton = useRef<HTMLButtonElement>(null)
  const { providers, activeId, isLoading, hasLoadedProviders, error: providerError } = useProviderStore()
  const [personal, setPersonal] = useState<EchoFlowTokenOption[]>([])
  const [keysState, setKeysState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [retry, setRetry] = useState(0)
  const [keysRequested, setKeysRequested] = useState(false)
  const [panel, setPanel] = useState<'manage' | 'more' | null>(null)
  const [edit, setEdit] = useState<CredentialEdit>()
  const [consoleFailed, setConsoleFailed] = useState(false)
  const [resetTarget, setResetTarget] = useState<EchoFlowTokenOption>()
  const [resetBusy, setResetBusy] = useState(false)
  const [resetError, setResetError] = useState(false)
  const [bindTarget, setBindTarget] = useState<EchoFlowTokenOption>()
  const [bindValue, setBindValue] = useState('')
  const [bindBusy, setBindBusy] = useState(false)
  const [bindError, setBindError] = useState<string>()
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof echoflowApi.tokenUsage>>>()
  const [editKey, setEditKey] = useState<EchoFlowTokenOption>()
  const accountVersion = useRef(0)
  const [owner] = useState(connectionSignal)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState<EchoFlowChannelSource>()
  const updatePersonalGroup = useCallback((token: EchoFlowTokenOption, group?: string) => {
    setPersonal(items => items.map(item => item.id === token.id ? { ...item, group } : item))
    setFilter(current => current === token.group ? '' : current)
  }, [])
  useEffect(() => {
    if (!dedicated || !keysRequested) return
    let cancelled = false
    setKeysState('loading')
    void echoflowApi.personalKeys().then(({ keys }) => {
      if (cancelled) return
      setPersonal(keys)
      setKeysState('ready')
    }).catch(() => {
      if (!cancelled) setKeysState('failed')
    })
    return () => { cancelled = true }
  }, [dedicated, retry, keysRequested])

  useEffect(() => {
    setUsage(undefined)
    if (dedicated || panel !== 'manage' || !account || account.live === false) return
    let cancelled = false
    void echoflowApi.tokenUsage(account.userId).then(summary => {
      if (!cancelled && !owner.aborted) setUsage(summary)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [dedicated, panel, account, owner])

  useLayoutEffect(() => {
    setResetTarget(undefined)
    setResetBusy(false)
    setBindBusy(false)
    setEditKey(undefined)
    setBindTarget(undefined)
    setBindValue('')
    setSelected('')
    setEdit(undefined)
    setQuery('')
    setFilter('')
    if (!dedicated && !account?.userId) setPanel(current => current === 'manage' ? null : current)
    return () => { accountVersion.current++ }
  }, [dedicated, account?.userId, account?.live])

  const choices: Choice[] = []
  const bindingsFor = (source: EchoFlowChannelSource) => providers.filter(provider => sourceMatches(provider, source))
  if (dedicated && oauth?.loggedIn && oauth.bindingId) {
    const source: EchoFlowChannelSource = { kind: 'oauth', subject: oauth.subject, bindingId: oauth.bindingId, grantId: siHubGrantExpectation(oauth) }
    const matches = bindingsFor(source)
    choices.push({ id: sourceId(source), source, label: t('echoflowsihub.auth'), group: t('echoflowsihub.authGroup'),
      supportsProviderTarget: oauth.supportsProviderTarget, provider: boundProvider(matches, activeId) ?? matches[0] })
  }
  const addToken = (token: EchoFlowTokenOption, source: EchoFlowChannelSource) => {
    const bindings = bindingsFor(source)
    const provider = boundProvider(bindings, activeId)
    const reason = source.kind === 'account' && account?.live === false ? 'echoflowsihub.unavailable' : tokenIssue(token)
    const keyIssue = reason && t(reason)
    const issue = keyIssue ?? (!provider && bindings.length > 1 ? t('echoflowsihub.multipleMappings') : undefined)
    const group = token.group || t('echoflowsihub.unknown')
    const name = stationKeyLabel(endpoint, token.name, t)
    choices.push({ id: sourceId(source), source, group, issue, token, provider, bindings, keyUnavailable: !!keyIssue,
      refreshedAt: source.kind === 'account' ? account?.refreshedAt : undefined,
      label: [name, token.keyPreview].filter(Boolean).join(' · ') })
  }
  if (account) {
    for (const token of account.tokens ?? []) addToken(token, { kind: 'account', endpoint, userId: account.userId, id: token.id })
  }
  if (dedicated) {
    for (const token of personal) addToken(token, { kind: 'personal', id: token.id })
  }
  const tokens = choices.filter((entry): entry is Choice & { token: EchoFlowTokenOption } => !!entry.token)
  const groups = [...new Set(tokens.filter(({ token }) => token.group).map(entry => entry.group))]
  const groupFilter = groups.includes(filter) ? filter : ''
  const search = query.trim().toLowerCase()
  const visible = tokens.filter(item => (!groupFilter || item.group === groupFilter) &&
    [item.label, item.token.name].some(text => text.toLowerCase().includes(search)))
  const available = choices.filter(item => !item.issue)
  const current = available.find(item => item.id === selected) ?? available.find(item => item.provider?.id === activeId)
    ?? available.find(item => item.provider) ?? available[0]
  const manage = dedicated ? t('echoflowsihub.keys') : t('echoflowsihub.tokens')
  const toggle = (next: 'manage' | 'more') => {
    if (next === 'manage' && dedicated) setKeysRequested(true)
    setPanel(panel === next ? null : next)
    setConsoleFailed(false)
    setQuery('')
    setFilter('')
  }
  const credentialChanged = (key?: EchoFlowTokenOption) => {
    if (key) {
      setPersonal(items => {
        if (edit?.action === 'remove') return items.filter(item => item.id !== key.id)
        if (!items.some(item => item.id === key.id)) return [...items, key]
        return items.map(item => item.id === key.id ? key : item)
      })
      if (edit?.action === 'add') setSelected(sourceId({ kind: 'personal', id: key.id }))
      if (edit?.action === 'remove') manageButton.current?.focus()
    } else {
      if (panel !== 'manage') manageButton.current?.focus()
      setPanel('manage')
    }
    setEdit(undefined)
    setFilter('')
    setQuery('')
  }
  const openConsole = () => {
    const url = ECHOFLOW_BASE_URLS[endpoint] + (dedicated ? '/keys' : '/console/token')
    setConsoleFailed(false)
    void getDesktopHost().shell.open(url).catch(() => setConsoleFailed(true))
  }
  const resetAccountToken = async () => {
    if (!resetTarget || !account || resetBusy || busy || owner.aborted) return
    const version = accountVersion.current
    setResetBusy(true)
    setResetError(false)
    try {
      await echoflowApi.resetTokenKey(resetTarget.id, account.userId)
      if (owner.aborted || version !== accountVersion.current) return
      setResetTarget(undefined)
      await refresh?.()
    } catch (error) {
      if (owner.aborted || version !== accountVersion.current) return
      if (channelFailure(error) === 'echoflowsihub.keySyncPending') {
        setResetTarget(undefined)
        await refresh?.()
      } else setResetError(true)
    } finally {
      if (version === accountVersion.current) setResetBusy(false)
    }
  }

  const submitBindKey = async () => {
    if (!bindTarget || !account || busy || bindBusy || owner.aborted) return
    const version = accountVersion.current
    setBindBusy(true)
    setBindError(undefined)
    try {
      await echoflowApi.bindTokenKey(endpoint, bindTarget.id, bindValue.trim(), account.userId)
      if (owner.aborted || version !== accountVersion.current) return
      setBindTarget(undefined)
      setBindValue('')
      await refresh?.()
    } catch (error) {
      if (owner.aborted || version !== accountVersion.current) return
      if (channelFailure(error) === 'echoflowsihub.keySyncPending') {
        setBindTarget(undefined)
        setBindValue('')
        await refresh?.()
      } else setBindError(t(channelFailure(error) ?? 'echoflowsihub.bindKeyFailed'))
    } finally {
      if (version === accountVersion.current) setBindBusy(false)
    }
  }

  const consoleButton = <Button variant="ghost" size="sm" icon={<ExternalLink size={14} strokeWidth={1.75} />} onClick={openConsole}>
    {t('echoflowApiOfficialLogin.openConsole')}
  </Button>
  const addButton = (dedicated || (connected && createToken)) && <Button variant="secondary" size="md"
    disabled={busy || (dedicated && keysState !== 'ready')} aria-haspopup="dialog"
    icon={<Plus size={14} strokeWidth={1.75} />} onClick={() => setEdit({ action: 'add' })}>
    {dedicated ? t('echoflowsihub.addKey') : t('echoflowApiOfficialLogin.createToken')}
  </Button>
  const field = (kind: 'group' | 'model', value: string, hint: string | undefined, icon: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-[var(--color-text-secondary)]">{t(`echoflowsihub.${kind}`)}</span>
      <button type="button" aria-label={t(`echoflowsihub.${kind}`) + ' · ' + value} aria-haspopup="dialog"
        aria-describedby={hint ? title + '-' + kind : undefined}
        className="flex h-10 min-w-0 items-center gap-2 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-left text-sm hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
        disabled={busy || !!current?.issue} onClick={() => setDraft(current?.source)}>
        {icon}<span className="min-w-0 flex-1 truncate">{value}</span><ChevronsUpDown size={14} strokeWidth={1.75} />
      </button>
      {hint && <span id={title + '-' + kind} className="break-words text-xs text-[var(--color-text-tertiary)]">{hint}</span>}
    </div>
  )
  return (
    <section aria-labelledby={title} data-setting-title={name} className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-60 items-center gap-3">
          <img aria-hidden="true" alt="" draggable={false} src={logoSrc}
            className="h-7 w-7 flex-shrink-0 rounded-[var(--radius-md)] object-contain" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={title} className="text-sm font-semibold">{name}</h3>
              {connected && <span className="text-xs text-[var(--color-success)]">{t('echoflowsihub.connected')}</span>}
            </div>
            <p className="text-[13px] leading-5 text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
              {oauth?.loggedIn ? oauth.name || t('echoflowsihub.authorized') : summary || (dedicated ? t('echoflowsihub.hint') : t('echoflowsihub.mainHint'))}
            </p>
          </div>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {login}
          {(account || dedicated) && <Button ref={manageButton} size="sm" variant="ghost" aria-label={manage}
            icon={<KeyRound size={15} strokeWidth={1.75} />} aria-expanded={panel === 'manage'}
            aria-controls={panel === 'manage' ? panelId : undefined} onClick={() => toggle('manage')}>
            {t('echoflowsihub.advancedSettings')}
          </Button>}
          {refresh && <IconButton ref={refreshingRef} label={t('echoflowApiOfficialLogin.refresh')} icon={<RefreshCw size={16} strokeWidth={1.75} />}
            onClick={refresh} disabled={busy} />}
          <IconButton label={t('echoflowsihub.more', { name })} icon={<Ellipsis size={16} strokeWidth={1.75} />}
            aria-expanded={panel === 'more'} aria-controls={panel === 'more' ? panelId : undefined} onClick={() => toggle('more')} />
        </div>
      </div>
      {panel === 'more' && <div id={panelId} className="flex flex-wrap items-center gap-2">
        {consoleButton}{actions}
      </div>}
      {feedback}
      {consoleFailed && <p role="alert">{t('echoflowsihub.unavailable')}</p>}
      {children}
      {panel === 'manage' && <div id={panelId} className="flex min-w-0 flex-col gap-3 border-t border-[var(--color-border-separator)] pt-3">
        {current && <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,210px),1fr))] gap-3">
          {field('group', current.group, current.label, <Layers size={16} strokeWidth={1.75} />)}
          {field('model', current.provider?.models.main || t('echoflowsihub.choose'),
            current.issue || (current.provider && t(formatLabels[current.provider.apiFormat])), <Boxes size={16} strokeWidth={1.75} />)}
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          {tokens.length > 0 && <SearchField containerClassName="min-w-0 flex-[1_1_150px]" label={t('echoflowsihub.search')}
            placeholder={t('echoflowsihub.search')} value={query} onChange={setQuery} clearLabel={t('common.clearSearch')} />}
          {groups.length > 0 && <SelectField labelHidden label={t('echoflowsihub.group')} containerClassName="min-w-0 max-w-full"
            options={[{ value: '', label: t('echoflowsihub.all') }, ...groups.map(group => ({ value: group, label: group }))]}
            value={groupFilter} onChange={setFilter} />}
          {addButton}
        </div>
        {dedicated && keysState === 'loading' && <p role="status">{t('common.loading')}</p>}
        {dedicated && keysState === 'failed' && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-[var(--color-error)]">{t('echoflowApiOfficialLogin.loadFailed')}</p>
          <Button variant="secondary" size="sm" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</Button>
        </div>}
        {visible.map(item => {
          const token = item.token
          const pendingKey = token.keyState === 'pending_listing' || token.pendingProviderSync
          const quota = token.unlimitedQuota ? t('echoflowApiOfficialLogin.unlimitedQuota')
            : token.remainQuotaText ?? (token.remainQuota !== undefined ? currency.format(token.remainQuota) : null)
          const raw = usage?.tokenUsage?.[token.id]
          const usageQuota = usage?.tokenUsageText?.[token.id] ??
            (raw !== undefined ? t('echoflowsihub.rawUsage', { count: raw.toLocaleString() }) : undefined)
          const usageLabel = usageQuota !== undefined
            ? t('echoflowsihub.weeklyUsage', { value: usageQuota })
            : undefined
          const details = [item.group, token.automatic && t('echoflowsihub.auto'), quota, usageLabel, item.issue, item.provider && t('echoflowApiOfficialLogin.added'),
            item.provider?.id === activeId && t('settings.providers.default')]
          return <div key={item.id} role="group" aria-label={item.label} className="flex flex-wrap items-center gap-2 text-sm">
            <div className="min-w-0 flex-[1_1_160px]">
              <p className="break-words">{item.label}</p>
              <p className="break-words text-xs text-[var(--color-text-secondary)]">
                {details.filter(Boolean).join(' · ')}
              </p>
            </div>
            {onStart && item.bindings?.map(provider => {
              const model = resolveProviderSlotModelId(provider, 'main')
              if (!model) return null
              return <Button key={provider.id} size="sm" variant="secondary" className="min-w-0 max-w-full"
                title={provider.name + ' · ' + model}
                disabled={busy || item.keyUnavailable || isLoading || !!providerError || !hasLoadedProviders}
                onClick={() => onStart(siHubSelection(provider, model))}>
                <span className="min-w-0 truncate">
                  {t(dedicated ? 'echoflowsihub.useKeyModel' : 'echoflowsihub.useMainModel', { model })}
                </span>
              </Button>
            })}
            <Button size="sm" variant="secondary" disabled={busy || !!item.issue} aria-haspopup="dialog"
              onClick={() => setDraft(item.source)}>{item.source.kind === 'personal' ? t('echoflowsihub.verify') : t('echoflowsihub.configure')}</Button>
            {item.source.kind === 'personal' ? <>
              <IconButton label={t('common.rename')} icon={<Pencil size={14} strokeWidth={1.75} />} disabled={busy}
                aria-haspopup="dialog" onClick={() => setEdit({ action: 'rename', token })} />
              <IconButton label={t('echoflowsihub.remove')} icon={<Trash2 size={14} strokeWidth={1.75} />} disabled={busy}
                aria-haspopup="dialog" tone="muted" hoverTone="danger" onClick={() => setEdit({ action: 'remove', token })} />
            </> : <Button variant="secondary" size="sm" disabled={!!item.provider || !!item.issue || busy} onClick={() => onAddFromToken?.({
              endpoint, userId: account?.userId, tokenId: token.id, tokenName: token.name,
              keyPreview: token.keyPreview, remainQuota: token.remainQuota, unlimitedQuota: token.unlimitedQuota, remainQuotaText: token.remainQuotaText,
            })}>{t('echoflowsihub.advanced')}</Button>}
            {!dedicated && onUseFreeToken && <Button variant="secondary" size="sm" disabled={busy || item.keyUnavailable}
              onClick={() => onUseFreeToken(token.id)}>{t('echoflowsihub.keyForFree')}</Button>}
            {!dedicated && item.source.kind === 'account' && <Button variant="ghost" size="sm" disabled={busy || resetBusy || !connected || pendingKey}
              onClick={() => { setResetTarget(token); setResetError(false) }}>
              {t('settings.echoflowAPIOfficialLogin.freeReset')}
            </Button>}
            {!dedicated && item.source.kind === 'account' && !pendingKey && !(token.hasKey ?? token.keyPreview) && <Button variant="secondary" size="sm" disabled={busy || !connected}
              aria-haspopup="dialog" onClick={() => { setBindTarget(token); setBindValue(''); setBindError(undefined) }}>
              {t('echoflowsihub.bindKey')}
            </Button>}
            {!dedicated && item.source.kind === 'account' && <IconButton label={t('echoflowsihub.editKey')}
              icon={<Pencil size={14} strokeWidth={1.75} />} disabled={busy || !connected || pendingKey} aria-haspopup="dialog"
              onClick={() => setEditKey(token)} />}
          </div>
        })}
        {!visible.length && (!dedicated || keysState === 'ready') && <p role="status" className="text-sm text-[var(--color-text-secondary)]">
          {tokens.length ? t('echoflowsihub.noResults') : dedicated ? t('echoflowsihub.empty')
            : connected && createToken ? t('echoflowApiOfficialLogin.noTokens') : t('echoflowsihub.unavailable')}
        </p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-[1_1_200px] text-xs text-[var(--color-text-secondary)]">
            {dedicated ? t('echoflowsihub.keyHint') : t('echoflowsihub.tokenHint')}
          </p>{consoleButton}
        </div>
      </div>}
      {draft && <EchoFlowModelDialog choices={choices} draft={draft} setDraft={setDraft} busy={busy}
        close={() => setDraft(undefined)} verified={updatePersonalGroup}
        saved={({ id, source, token }, group) => {
          if (source.kind === 'personal' && token && token.group !== group) updatePersonalGroup(token, group)
          setSelected(id)
          setDraft(undefined)
          if (panel === 'manage') manageButton.current?.focus()
          onChannelSaved?.(source.kind)
        }} />}
      {edit && <CredentialDialog edit={edit} dedicated={dedicated} busy={busy} createToken={createToken}
        close={() => setEdit(undefined)} changed={credentialChanged} />}
      <ConfirmDialog open={!!resetTarget} onClose={() => { if (!resetBusy) setResetTarget(undefined) }}
        onConfirm={resetAccountToken} title={t('settings.echoflowAPIOfficialLogin.freeResetTitle')}
        body={<div className="flex flex-col gap-2">
          <p>{t('settings.echoflowAPIOfficialLogin.freeResetWarning')}</p>
          {resetError && <p role="alert" className="text-sm text-[var(--color-error)]">{t('echoflowsihub.keyResetFailed')}</p>}
        </div>}
        confirmLabel={t('settings.echoflowAPIOfficialLogin.freeReset')} cancelLabel={t('common.cancel')} loading={resetBusy} />
      {bindTarget && <ActionDialog open onClose={() => { if (!bindBusy) setBindTarget(undefined) }}
        title={t('echoflowsihub.bindKey')} body={<div className="flex flex-col gap-3 text-sm">
          <p className="text-[var(--color-text-secondary)]">{t('echoflowsihub.bindKeyHint')}</p>
          <Input label={t('echoflowsihub.bindKeyInput')} type="password" autoComplete="off" value={bindValue} disabled={bindBusy}
            error={bindError} onChange={event => { setBindValue(event.target.value); setBindError(undefined) }} />
        </div>}
        actions={[
          { label: t('common.cancel'), onClick: () => { if (!bindBusy) setBindTarget(undefined) } },
          { label: t('echoflowsihub.bindKey'), variant: 'primary', onClick: submitBindKey, loading: bindBusy, disabled: !bindValue.trim() },
        ]} />}
      {editKey && account && <MainStationKeyEditor key={account.userId} userId={account.userId} busy={busy}
        token={editKey} onClose={() => setEditKey(undefined)} onSaved={() => {
          setEditKey(undefined)
          void refresh?.()
        }} />}
    </section>
  )
}
