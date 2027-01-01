import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, Eye, EyeOff, Unlink } from 'lucide-react'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { SiHubDedicatedLogin } from './SiHubDedicatedLogin'
import { MainStationModels } from './MainStationModels'
import {
  channelFailure, mainSetupError, prepareFreeModels, preparePaidModels, readMainSelection, type MainSetupState, type MainUse,
} from '@/lib/echoFlowChannels'
import { supportsSiHubSignIn } from '@/lib/providerModels'
import { startMainStationBrowserLogin, type MainBrowserPhase } from '@/lib/mainStationBrowserLogin'
import { connectionSignal } from '@/api/connectionLifetime'
import type { RuntimeSelection } from '@/types/runtime'
import { EchoFlowChannels } from './EchoFlowChannels'
import { Spinner } from '@/components/ui/Spinner'
import {
  echoflowApi,
  type EchoFlowAccount,
  type EchoFlowChannelSource,
  type EchoFlowEndpoint,
  type EchoFlowFreeSelection,
  type EchoFlowSiHubStatus,
  type EchoFlowTokenSource,
} from '../../api/echoflow'
import { DATE_LOCALES } from '@/features/tokenUsage/heatmapModel'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTranslation, type TranslationKey } from '../../i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import type { EchoFlowLoginResult, EchoFlowMainLoginResult, PreviewBounds } from '@/lib/desktopHost/types'
import { ApiError } from '../../api/client'

type Props = {
  onAddFromToken?: (source: EchoFlowTokenSource) => void
  onStart?: (selection: RuntimeSelection) => void
  onChannelSaved?: (kind: EchoFlowChannelSource['kind']) => void
  onOAuthChange?: (status: EchoFlowSiHubStatus | null) => void
  onBindingChange?: (hasAccount: boolean) => void
  loginPaneHost?: RefObject<HTMLDivElement>
  onLoginActive?: (active: boolean) => void
}

type LoginAttempt = {
  id: string
  endpoint: EchoFlowEndpoint
  run: (bounds: PreviewBounds | null) => Promise<void>
  onClose: () => void
}

const APP_OVERLAYS = [
  '[aria-modal="true"]',
  ...[
    'var(--z-scrim)', 'var(--z-drawer)', 'var(--z-dialog)', 'var(--z-sheet)',
    'var(--z-dropdown)', 'var(--z-popover)', 'var(--z-tooltip)', 'var(--z-toast)',
  ].flatMap((layer) => [`[class*="z-[${layer}]"]`, `[style*="${layer}"]`]),
].join(',')

function readLoginBounds(placeholder: HTMLElement): PreviewBounds | null {
  const rect = placeholder.getBoundingClientRect()
  if (document.hidden || !rect.width || !rect.height || placeholder.closest('[hidden], [inert]')) return null

  // The native view always paints above the renderer, even above DOM overlays.
  for (const overlay of document.querySelectorAll(APP_OVERLAYS)) {
    if (overlay.contains(placeholder) || window.getComputedStyle(overlay).visibility === 'hidden') continue
    const other = overlay.getBoundingClientRect()
    if (other.width && other.height && other.left < rect.right && other.right > rect.left &&
        other.top < rect.bottom && other.bottom > rect.top) return null
  }

  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

type Credentials = {
  userId: string
  managementToken: string
  userIdEdited?: boolean
}

type Accounts = Record<EchoFlowEndpoint, EchoFlowAccount | null>
type LoadAccounts = (endpoints: readonly EchoFlowEndpoint[], reportFailure?: boolean) => Promise<Partial<Accounts>>
type LineFeedback = {
  busy?: 'bind' | 'refresh' | 'disconnect' | 'createToken' | 'setup' | 'browserAuth'
  loadError?: string
  error?: string
  notice?: string
}

const ENDPOINTS = ['main', 'dedicated'] as const
const ACCOUNT_RECHECK_DELAYS = [0, 250, 750]
const pendingDisconnects = new Map<EchoFlowEndpoint, Promise<unknown>>()

function isLive(account: EchoFlowAccount | null | undefined): account is EchoFlowAccount {
  return Boolean(account && account.live !== false)
}

// The gateway says why it refused; a bare "failed" leaves the user guessing.
function withReason(message: string, caught: unknown): string {
  if (!(caught instanceof ApiError) || !caught.message || /^API error \d+$/.test(caught.message)) return message
  return `${message} — ${caught.message}`
}

export function EchoFlowAPIOfficialLogin({
  onStart, onAddFromToken, onChannelSaved, onBindingChange, onOAuthChange, loginPaneHost, onLoginActive,
}: Props) {
  const t = useTranslation()
  const locale = DATE_LOCALES[useSettingsStore(state => state.locale)]
  const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' })
  const loginTitleId = useId()
  const consentId = useId()
  const [dedicatedLoginActive, setDedicatedLoginActive] = useState(false)
  const [attempts, setAttempts] = useState<Partial<Record<MainUse, MainSetupState>>>({})
  const [owner] = useState(connectionSignal)
  const [login, setLogin] = useState<LoginAttempt | null>(null)
  const [disconnectUser, setDisconnectUser] = useState<string>()
  const activeLoginId = useRef<string | null>(null)
  const placeholderRef = useRef<HTMLDivElement>(null)
  const signInButtonRef = useRef<HTMLButtonElement>(null)
  const [echoflowsihub, setEchoFlowSiHub] = useState<EchoFlowSiHubStatus | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const restoreSignInFocus = useRef(false)
  const [accounts, setAccounts] = useState<Partial<Accounts>>({})
  const accountVersions = useRef({ main: 0, dedicated: 0 })
  const readVersions = useRef({ main: 0, dedicated: 0 })
  const loadAccounts = useRef<LoadAccounts | null>(null)
  const [credentials, setCredentials] = useState<Credentials>({ userId: '', managementToken: '' })
  const [showManagementToken, setShowManagementToken] = useState(false)
  const [credentialEditor, setCredentialEditor] = useState(false)
  const [feedback, setFeedback] = useState<Record<EchoFlowEndpoint, LineFeedback>>({ main: {}, dedicated: {} })
  const [browserPhase, setBrowserPhase] = useState<MainBrowserPhase>()
  const browserAuth = useRef<ReturnType<typeof startMainStationBrowserLogin> | null>(null)

  useEffect(() => () => {
    browserAuth.current?.cancel()
    browserAuth.current = null
  }, [])

  const { busy } = feedback.main
  const account = accounts.main
  const desktopHost = getDesktopHost()
  const canUseNativeLogin = desktopHost.capabilities.echoFlowAccount
  const canConfirmNativeLogin = canUseNativeLogin && !!desktopHost.echoFlow.openMainLogin
  const canUseBrowserAuth = !desktopHost.isDesktop && supportsSiHubSignIn()
  const canUseAccountAuth = canUseNativeLogin || canUseBrowserAuth

  const endpointLabels: Record<EchoFlowEndpoint, string> = {
    main: t('echoflowsihub.main'),
    dedicated: t('echoflowsihub.expressName'),
  }

  useEffect(() => {
    const load: LoadAccounts = async (endpoints, reportFailure = true) => {
      if (!endpoints.length || loadAccounts.current !== load) return {}
      const versions = { ...accountVersions.current }
      const reads = { ...readVersions.current }
      for (const endpoint of endpoints) reads[endpoint] = ++readVersions.current[endpoint]
      const currentEndpoints = () => loadAccounts.current === load ? endpoints.filter(endpoint =>
        versions[endpoint] === accountVersions.current[endpoint] && reads[endpoint] === readVersions.current[endpoint],
      ) : []

      try {
        const { account: legacyAccount, accounts: loadedAccounts } = await echoflowApi.getAccounts()
        const next = loadedAccounts ?? { main: legacyAccount, dedicated: null }
        const accepted: Partial<Accounts> = {}
        for (const endpoint of currentEndpoints()) {
          const candidate = next[endpoint]
          const loaded = candidate?.endpoint && candidate.endpoint !== endpoint ? null : candidate
          accepted[endpoint] = loaded
          if (endpoint === 'main' && loaded) {
            setCredentials(current => current.userIdEdited ? current : { ...current, userId: loaded.userId })
          }
          setFeedback(current => ({
            ...current,
            [endpoint]: { ...current[endpoint], loadError: undefined },
          }))
        }
        if (Object.keys(accepted).length) {
          if (signInButtonRef.current === document.activeElement) restoreSignInFocus.current = true
          setAccounts(current => ({ ...current, ...accepted }))
        }
        return accepted
      } catch {
        if (reportFailure) {
          for (const endpoint of currentEndpoints()) setFeedback(current => ({
            ...current,
            [endpoint]: { ...current[endpoint], loadError: t('echoflowApiOfficialLogin.loadFailed') },
          }))
        }
        return {}
      }
    }
    loadAccounts.current = load
    void load(ENDPOINTS)
    const host = getDesktopHost().echoFlow
    if (canUseNativeLogin) {
      for (const endpoint of ENDPOINTS) {
        const version = accountVersions.current[endpoint]
        const disconnect = pendingDisconnects.get(endpoint)
        if (disconnect) {
          setLineFeedback(endpoint, { busy: 'disconnect' })
          void disconnect.then(() => undefined, () => t('echoflowApiOfficialLogin.disconnectFailed')).then(async error => {
            if (loadAccounts.current !== load || accountVersions.current[endpoint] !== version) return
            await load([endpoint])
            if (loadAccounts.current === load && accountVersions.current[endpoint] === version) {
              setLineFeedback(endpoint, { busy: undefined, error })
            }
          })
        }
        void host.whenAccountRestored(endpoint).then(async (changed) => {
          if (!changed) return
          // A previous mount's unknown result can leave the old account live until a delayed commit.
          for (const delay of ACCOUNT_RECHECK_DELAYS) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay))
            if (loadAccounts.current !== load || accountVersions.current[endpoint] !== version) return
            await load([endpoint], delay === 0)
          }
        }).catch(() => {})
      }
    }
    return () => { loadAccounts.current = null }
  }, [])

  useEffect(() => {
    onBindingChange?.(isLive(accounts.main) || isLive(accounts.dedicated) || echoflowsihub?.loggedIn === true)
  }, [accounts, echoflowsihub, onBindingChange])

  useEffect(() => { onOAuthChange?.(echoflowsihub) }, [echoflowsihub, onOAuthChange])

  const updateCredentials = (patch: Partial<Credentials>) => {
    setCredentials(current => ({
      ...current, ...patch,
      ...(patch.userId !== undefined && { userIdEdited: true }),
    }))
  }

  const setLineFeedback = (endpoint: EchoFlowEndpoint, patch: LineFeedback) => {
    setFeedback(current => ({ ...current, [endpoint]: { ...current[endpoint], ...patch } }))
  }

  const startOperation = (endpoint: EchoFlowEndpoint, busy?: LineFeedback['busy']) => {
    if (endpoint === 'main' && (busy === 'bind' || busy === 'browserAuth' || !busy)) setAttempts({})
    const mount = loadAccounts.current
    const version = ++accountVersions.current[endpoint]
    setLineFeedback(endpoint, { busy, error: undefined, loadError: undefined, notice: undefined })
    return () => !owner.aborted && mount !== null && loadAccounts.current === mount && accountVersions.current[endpoint] === version
  }

  const storeAccount = (endpoint: EchoFlowEndpoint, next: EchoFlowAccount | null) => {
    readVersions.current[endpoint]++
    setAccounts(current => ({ ...current, [endpoint]: next }))
  }

  const isWriting = busy !== undefined && busy !== 'refresh'

  const saveAccount = async () => {
    if (!credentials.userId.trim() || !credentials.managementToken.trim() || isWriting) return
    const endpoint = 'main'
    const isCurrent = startOperation(endpoint, 'bind')
    try {
      if (canUseNativeLogin) await desktopHost.echoFlow.whenAccountRestored(endpoint)
      if (!isCurrent()) return
      const { account: savedAccount } = await echoflowApi.bindAccount(
        endpoint,
        credentials.userId,
        credentials.managementToken,
      )
      if (!isCurrent()) return
      storeAccount(endpoint, savedAccount)
      setCredentials({ userId: savedAccount.userId, managementToken: '' })
      setShowManagementToken(false)
      setCredentialEditor(false)
    } catch {
      if (!isCurrent()) return
      setLineFeedback(endpoint, { error: t('echoflowApiOfficialLogin.bindFailed') })
      void loadAccounts.current?.([endpoint], false)
    } finally {
      if (isCurrent()) setLineFeedback(endpoint, { busy: undefined })
    }
  }

  const signIn = (withFreeModels: boolean) => {
    const endpoint = 'main'
    if (owner.aborted || activeLoginId.current || isWriting || dedicatedLoginActive) return
    const id = crypto.randomUUID()
    const isCurrent = startOperation(endpoint)
    activeLoginId.current = id
    restoreSignInFocus.current = true
    onLoginActive?.(true)
    const onClose = () => onLoginActive?.(false)
    setLogin({ id, endpoint, onClose, run: async (bounds) => {
      const host = getDesktopHost().echoFlow
      let outcome: EchoFlowLoginResult | EchoFlowMainLoginResult
      try {
        outcome = host.openMainLogin ? await host.openMainLogin(id, bounds) : await host.openLogin(endpoint, id, bounds)
      } catch {
        outcome = 'failed'
      }
      const paneOpen = activeLoginId.current === id
      if (paneOpen) {
        activeLoginId.current = null
        onClose()
        setLogin(null)
      }
      const load = loadAccounts.current
      if (!load || !isCurrent()) return

      if (outcome === 'unknown' || outcome === 'cancelled') {
        const unknown = outcome === 'unknown'
        if (unknown && paneOpen) setLineFeedback(endpoint, { notice: t('echoflowApiOfficialLogin.signInUnknown') })
        // A cancelled retry can race the end of an earlier write with an unknown outcome.
        if (!unknown) await host.whenAccountRestored(endpoint).catch(() => false)
        for (const delay of ACCOUNT_RECHECK_DELAYS) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay))
          if (!isCurrent()) return
          const { [endpoint]: loaded } = await load([endpoint], false)
          if (!isCurrent()) return
          // A live account alone does not confirm a new binding without a prior snapshot.
          if (unknown && account !== undefined && isLive(loaded) && (!isLive(account) || loaded.userId !== account.userId)) {
            if (paneOpen) setLineFeedback(endpoint, { notice: undefined })
            return
          }
        }
      } else if (paneOpen && typeof outcome === 'object' && outcome?.status === 'authenticated' && 'userId' in outcome) {
        setLineFeedback(endpoint, { busy: 'refresh' })
        const loaded = await load([endpoint])
        if (!isCurrent()) return
        if (loaded.main === undefined) {
          setLineFeedback(endpoint, { busy: undefined })
          return
        }
        if (!outcome.userId || loaded.main?.userId !== outcome.userId) {
          setLineFeedback(endpoint, { busy: undefined, error: t('echoflowsihub.accountChanged') })
          return
        }
        await confirmMainLogin(loaded.main, isCurrent, withFreeModels, outcome.requiresConfirmation ? 'restored' : 'embedded')
      } else if (outcome === 'authenticated' && paneOpen && !host.openMainLogin && !withFreeModels) {
        // Older hosts return no identity. They can refresh an account, but never provision a Key.
        setLineFeedback(endpoint, { busy: 'refresh' })
        const loaded = await load([endpoint])
        if (isCurrent()) void refreshLine(endpoint, isCurrent, loaded[endpoint]?.userId)
      } else {
        if (paneOpen) setLineFeedback(endpoint, { error: t('echoflowApiOfficialLogin.signInFailed') })
        void load([endpoint], false)
      }
    } })
  }

  const cancelLogin = () => {
    const id = activeLoginId.current
    if (!id) return
    activeLoginId.current = null
    void getDesktopHost().echoFlow.cancelLogin(id).catch(() => {})
    login?.onClose()
    setLogin(null)
  }

  useLayoutEffect(() => {
    if (login || !restoreSignInFocus.current) return
    signInButtonRef.current?.focus({ preventScroll: true })
    restoreSignInFocus.current = false
  }, [login, accounts])

  useLayoutEffect(() => {
    const placeholder = placeholderRef.current
    if (!login || activeLoginId.current !== login.id) return
    if (!placeholder) return

    cancelButtonRef.current?.focus({ preventScroll: true })
    const host = getDesktopHost().echoFlow
    let bounds = readLoginBounds(placeholder)
    void login.run(bounds)

    const update = () => {
      if (activeLoginId.current !== login.id) return
      const next = readLoginBounds(placeholder)
      if (next?.x === bounds?.x && next?.y === bounds?.y && next?.width === bounds?.width && next?.height === bounds?.height) return
      bounds = next
      void host.setLoginBounds(login.id, next).catch(() => {})
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    resize?.observe(placeholder)
    const overlays = new MutationObserver(update)
    overlays.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'inert', 'aria-modal'] })
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    document.addEventListener('visibilitychange', update)
    document.addEventListener('transitionend', update)
    return () => {
      resize?.disconnect()
      overlays.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      document.removeEventListener('visibilitychange', update)
      document.removeEventListener('transitionend', update)
      if (activeLoginId.current === login.id) {
        activeLoginId.current = null
        void host.cancelLogin(login.id).catch(() => {})
        login.onClose()
      }
    }
  }, [login])

  const refreshLine = async (
    endpoint: EchoFlowEndpoint, isCurrent: () => boolean, userId?: string, reloadProviders = false,
  ) => {
    try {
      const { account: refreshed } = await echoflowApi.refreshAccount(endpoint, userId)
      if (!isCurrent()) return
      if ((userId && refreshed.userId !== userId) || (refreshed.endpoint && refreshed.endpoint !== endpoint)) {
        setLineFeedback(endpoint, { error: t('echoflowsihub.accountChanged') })
        await loadAccounts.current?.([endpoint], false)
        return
      }
      storeAccount(endpoint, refreshed)
      return refreshed
    } catch (caught) {
      if (!isCurrent()) return
      const problem = channelFailure(caught)
      const message = problem ? t(problem) : caught instanceof ApiError && caught.status === 409
        ? t('echoflowsihub.accountChanged') : withReason(t('echoflowApiOfficialLogin.refreshFailed'), caught)
      setLineFeedback(endpoint, { notice: undefined, error: message })
      // The server can drop a rejected credential, so re-read its line locally.
      await loadAccounts.current?.([endpoint], false)
    } finally {
      if (isCurrent() && reloadProviders) {
        // The account refresh may have published a rotated Key to the provider index.
        const state = useProviderStore.getState()
        const read = await state.fetchProviders().then(() => useProviderStore.getState(), () => null)
        if (isCurrent() && (!read?.hasLoadedProviders || read.isLoading || read.error)) {
          setLineFeedback(endpoint, { loadError: t('echoflowsihub.confirmFailed') })
        }
      }
      if (isCurrent()) setLineFeedback(endpoint, { busy: undefined })
    }
  }

  const refreshAccount = async () => {
    if (busy || !account || owner.aborted) return
    await refreshLine('main', startOperation('main', 'refresh'), account.userId, true)
  }

  const disconnectAccount = async (endpoint: EchoFlowEndpoint) => {
    if ((feedback[endpoint].busy && feedback[endpoint].busy !== 'refresh') || !accounts[endpoint] || pendingDisconnects.has(endpoint)) return
    const { userId } = accounts[endpoint]
    const isCurrent = startOperation(endpoint, 'disconnect')
    try {
      // Only the Electron host can drop the partition cookies on sign-out.
      const disconnect = canUseNativeLogin
        ? desktopHost.echoFlow.signOut(endpoint, userId)
        : echoflowApi.disconnectAccount(endpoint, userId)
      pendingDisconnects.set(endpoint, disconnect)
      await disconnect
      if (!isCurrent()) return
      storeAccount(endpoint, null)
      if (endpoint === 'main') {
        setAttempts({})
        setCredentials({ userId: '', managementToken: '' })
        setShowManagementToken(false)
        setCredentialEditor(false)
      }
    } catch (error) {
      if (!isCurrent()) return
      setLineFeedback(endpoint, { error: t(error instanceof ApiError && error.status === 409
        ? 'echoflowsihub.accountChanged' : 'echoflowApiOfficialLogin.disconnectFailed') })
      await loadAccounts.current?.([endpoint], false)
    } finally {
      pendingDisconnects.delete(endpoint)
      if (isCurrent()) setLineFeedback(endpoint, { busy: undefined })
    }
  }

  // The site console creates tokens with unlimited quota and no expiry, so a
  // user who never opened the console still gets a usable key here.
  const createToken = async (name: string) => {
    if (isWriting || !account) return false
    const endpoint = 'main'
    const isCurrent = startOperation(endpoint, 'createToken')
    try {
      const { account: refreshed } = await echoflowApi.createToken(endpoint, name, account.userId)
      if (!isCurrent()) return false
      storeAccount(endpoint, refreshed)
      setLineFeedback(endpoint, { notice: t('echoflowApiOfficialLogin.tokenCreated') })
      return true
    } catch (caught) {
      if (isCurrent()) setLineFeedback(endpoint, { error: withReason(t('echoflowApiOfficialLogin.createTokenFailed'), caught) })
      return false
    } finally {
      if (isCurrent()) setLineFeedback(endpoint, { busy: undefined })
    }
  }

  const accountSummary = account
    ? [
        t('echoflowApiOfficialLogin.userIdSummary', { id: account.userId }),
        account.username,
        account.balance !== undefined && `${t('echoflowApiOfficialLogin.balance')} ${formatStationAmount(account.balance, account.currencySymbol, account.currencyTokens, currency)}`,
        account.refreshedAt ? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(account.refreshedAt) : t('echoflowApiOfficialLogin.neverSynced'),
      ].filter(Boolean).join(' · ')
    : t('echoflowApiOfficialLogin.neverSynced')

  const credentialForm = (
    <div className="flex flex-wrap items-center gap-2">
      <Input value={credentials.userId} onChange={event => updateCredentials({ userId: event.target.value })}
        containerClassName="min-w-0 flex-[1_1_130px]" disabled={isWriting}
        placeholder={t('echoflowApiOfficialLogin.userId')} aria-label={t('echoflowApiOfficialLogin.userId')} />
      <div className="relative min-w-0 flex-[2_1_180px]">
        <Input type={showManagementToken ? 'text' : 'password'} value={credentials.managementToken}
          onChange={event => updateCredentials({ managementToken: event.target.value })}
          className="pr-10" disabled={isWriting} autoComplete="off"
          placeholder={t('echoflowApiOfficialLogin.managementToken')} aria-label={t('echoflowApiOfficialLogin.managementToken')} />
        <IconButton
          size="xl"
          tone="muted"
          className="absolute right-0 top-0"
          icon={showManagementToken ? <EyeOff size={16} strokeWidth={1.75} /> : <Eye size={16} strokeWidth={1.75} />}
          label={showManagementToken ? t('echoflowApiOfficialLogin.hideManagementToken') : t('echoflowApiOfficialLogin.showManagementToken')}
          onClick={() => setShowManagementToken(current => !current)}
        />
      </div>
      <Button size="md" onClick={() => void saveAccount()} loading={busy === 'bind'}
        disabled={isWriting || !credentials.userId.trim() || !credentials.managementToken.trim()}>
        {account ? t('echoflowApiOfficialLogin.updateToken') : t('echoflowApiOfficialLogin.bindAccount', { endpoint: endpointLabels.main })}
      </Button>
      <Button variant="secondary" size="md" disabled={isWriting} onClick={() => {
        setCredentials({ userId: account?.userId ?? '', managementToken: '' })
        setShowManagementToken(false)
        setCredentialEditor(false)
      }}>
        {t('echoflowApiOfficialLogin.cancel')}
      </Button>
    </div>
  )

  const loginHost = loginPaneHost?.current
  const loginPane = login && (
    <section
      aria-labelledby={loginTitleId}
      className={loginHost ? 'absolute inset-0 flex overflow-hidden bg-[var(--color-surface)]' : 'flex min-h-0 flex-1'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        cancelLogin()
      }}
    >
      <div className="mx-auto flex min-w-0 w-full max-w-[1120px] flex-col gap-4 px-10 pt-9 pb-4">
        <SettingsPageHeader
          titleId={loginTitleId}
          title={t('echoflowApiOfficialLogin.signIn')}
          description={endpointLabels[login.endpoint]}
          action={<Button ref={cancelButtonRef} variant="secondary" size="base" onClick={cancelLogin}>{t('echoflowApiOfficialLogin.cancel')}</Button>}
        />
        <div ref={placeholderRef} data-testid="echoflow-login-placeholder" className="flex min-h-0 flex-1 items-center justify-center bg-[var(--color-surface-container-low)]">
          <Spinner label={t('common.loading')} />
        </div>
      </div>
    </section>
  )

  const messages = ({ error, notice, loadError }: LineFeedback) => <>
    {loadError && <p role="alert" className="text-sm text-[var(--color-error)]">{loadError}</p>}
    {error && <p role="alert" className="text-sm text-[var(--color-error)]">{error}</p>}
    {notice && <p role="status" className="text-sm text-[var(--color-text-secondary)]">{notice}</p>}
  </>

  const loginBlocked = isWriting || !!login || dedicatedLoginActive
  const embeddedAction = canUseNativeLogin && (!isLive(account) || !canConfirmNativeLogin)
  const mainLogin = embeddedAction && <Button ref={signInButtonRef} size="sm" variant="secondary"
    onClick={() => signIn(false)} disabled={loginBlocked}>{t(isLive(account) ? 'echoflowsihub.switchAccount' : 'echoflowApiOfficialLogin.signIn')}</Button>
  const browserAuthLogin = canUseAccountAuth && !browserPhase && <Button size="sm" variant="secondary"
    disabled={loginBlocked} icon={<ExternalLink size={14} strokeWidth={1.75} />}
    onClick={() => void startBrowserAuth(false)}>
    {t(isLive(account) && !embeddedAction ? 'echoflowsihub.switchAccount' : 'echoflowApiOfficialLogin.browserAuthSignIn')}
  </Button>

  const confirmMainLogin = async (
    confirmed: EchoFlowAccount, isCurrent: () => boolean, withFreeModels: boolean, source: 'embedded' | 'restored' | 'browser',
  ) => {
    const { userId } = confirmed
    if (!userId?.trim() || (confirmed.endpoint && confirmed.endpoint !== 'main') || !isLive(confirmed)) {
      setLineFeedback('main', { busy: undefined, error: t('echoflowsihub.accountChanged') })
      return
    }
    storeAccount('main', confirmed)
    setCredentials(current => current.userIdEdited ? current : { ...current, userId })
    setLineFeedback('main', { busy: 'refresh' })
    const pendingKey = confirmed.tokens?.some(token => token.pendingProviderSync)
    const refreshed = await refreshLine('main', isCurrent, userId, pendingKey)
    if (!refreshed || !isCurrent() || !isLive(refreshed)) return
    if (withFreeModels && source === 'restored') {
      setLineFeedback('main', { notice: t('echoflowApiOfficialLogin.confirmRestored') })
    } else if (withFreeModels) {
      await setup('free', isCurrent, { userId })
    } else if (source === 'browser') {
      setLineFeedback('main', { notice: t('echoflowApiOfficialLogin.browserAuthSuccess') })
    }
  }

  const cancelBrowserAuth = async () => {
    const attempt = browserAuth.current
    if (!attempt) return
    const isCurrent = startOperation('main')
    browserAuth.current = null
    setBrowserPhase(undefined)
    const status = await attempt.cancel()
    if (isCurrent() && status !== 'cancelled') await loadAccounts.current?.(['main'])
  }

  const startBrowserAuth = async (withFreeModels: boolean) => {
    if (owner.aborted || browserAuth.current || loginBlocked) return
    const isCurrent = startOperation('main', 'browserAuth')
    setBrowserPhase('opening')
    const attempt = startMainStationBrowserLogin(setBrowserPhase)
    browserAuth.current = attempt
    const result = await attempt.result
    if (browserAuth.current !== attempt || !isCurrent()) return
    browserAuth.current = null
    setBrowserPhase(undefined)
    if (result.status === 'authorized' && result.account) {
      await confirmMainLogin(result.account, isCurrent, withFreeModels, 'browser')
      return
    }
    if (result.status === 'cancelled') {
      setLineFeedback('main', { busy: undefined, notice: t('echoflowsihub.cancelled') })
      return
    }
    let error = t('echoflowApiOfficialLogin.browserAuthFailed')
    if (result.status === 'browser_unavailable') error = t('echoflowsihub.browserUnavailable')
    else if (result.status === 'popup_blocked') error = t('echoflowsihub.popupBlocked')
    else if (result.status === 'request_failed') error = withReason(error, result.cause)
    else if (result.status === 'expired') error = t('echoflowApiOfficialLogin.browserAuthExpired')
    else if (result.reason === 'denied') error = t('echoflowApiOfficialLogin.browserAuthDenied')
    else if (result.reason === 'account_unverified') error = t('echoflowApiOfficialLogin.browserAuthUnverified')
    else if (result.reason === 'save_failed') error = t('echoflowApiOfficialLogin.signInUnknown')
    setLineFeedback('main', { busy: undefined, error })
  }

  const clearAttempt = (use: MainUse) => {
    setAttempts(current => ({ ...current, [use]: undefined }))
  }

  const setup = async (use: MainUse, isCurrent: () => boolean, attempt: MainSetupState) => {
    const { userId, input, syncOnly } = attempt
    let receipt = attempt.receipt
    const record = (error?: TranslationKey) => {
      const result = { userId, input, syncOnly, receipt, error }
      setAttempts(current => ({ ...current, [use]: result }))
    }
    setLineFeedback('main', { busy: 'setup' })
    record()
    try {
      if (!receipt) {
        const prepared = use === 'paid'
          ? await preparePaidModels(userId, isCurrent)
          : await prepareFreeModels(userId, input)
        if (!isCurrent()) return
        if (!('providerId' in prepared)) {
          // Protocol metadata is optional on older main-station catalogs.
          // Let the user choose it in the existing account-backed form.
          const loaded = await loadAccounts.current?.(['main'])
          if (!isCurrent()) return
          if (loaded?.main?.userId !== userId || !isLive(loaded.main)) {
            record('echoflowsihub.accountChanged')
          } else if (onAddFromToken) onAddFromToken(prepared)
          else record('echoflowsihub.advancedHint')
          return
        }
        receipt = prepared
        record()
      }
      const result = await readMainSelection(receipt, isCurrent)
      if (!isCurrent()) return
      storeAccount('main', result.account)
      clearAttempt(use)
      if (!syncOnly) onStart?.(result.selection)
    } catch (error) {
      if (!isCurrent()) return
      record(receipt ? 'echoflowsihub.confirmFailed' : mainSetupError(error, use))
      await loadAccounts.current?.(['main'], false)
    } finally {
      if (isCurrent()) setLineFeedback('main', { busy: undefined })
    }
  }

  const startMain = (use: MainUse, input?: EchoFlowFreeSelection, syncOnly = false) => {
    if (!isLive(account) || busy || login || dedicatedLoginActive || owner.aborted) return
    const previous = attempts[use]
    const attempt = !input && previous?.userId === account.userId
      ? previous : { userId: account.userId, input, syncOnly }
    void setup(use, startOperation('main', 'setup'), attempt)
  }

  const mainConnected = isLive(account)
  const canResume = browserPhase === 'waiting' || browserPhase === 'reopening' || browserPhase === 'reopenFailed' || browserPhase === 'popupBlocked'
  return (<>
    <div className={loginPane && !loginHost ? 'hidden' : 'divide-y divide-[var(--color-border-separator)] rounded-[var(--radius-xl)] border border-[var(--color-border)]'}>
      <SiHubDedicatedLogin account={accounts.dedicated} currency={currency} onStart={onStart}
        onChannelSaved={onChannelSaved} onAddFromToken={onAddFromToken} onOAuthChange={setEchoFlowSiHub}
        otherLoginActive={!!login || !!busy} onAuthorizing={setDedicatedLoginActive}
        busy={!!feedback.dedicated.busy} feedback={messages(feedback.dedicated)}
        actions={accounts.dedicated && <>
            <span className="text-xs">{[accounts.dedicated.username, t('echoflowApiOfficialLogin.userIdSummary', { id: accounts.dedicated.userId })].filter(Boolean).join(' · ')}</span>
            {isLive(accounts.dedicated) && <Button variant="secondary" size="sm" disabled={!!feedback.dedicated.busy}
              onClick={() => void refreshLine('dedicated', startOperation('dedicated', 'refresh'), accounts.dedicated?.userId)}>{t('echoflowsihub.legacyRefresh')}</Button>}
            <Button variant="secondary" size="sm" disabled={!!feedback.dedicated.busy} aria-haspopup="dialog"
              onClick={() => setDisconnectUser(accounts.dedicated?.userId)}>
              {t('echoflowsihub.legacyDisconnect')}
            </Button>
        </>} />
      <EchoFlowChannels endpoint="main" account={account} summary={account ? accountSummary : undefined}
        currency={currency} onStart={onStart} onAddFromToken={onAddFromToken} onChannelSaved={onChannelSaved}
        busy={!!busy || !!login || dedicatedLoginActive} refresh={mainConnected ? refreshAccount : undefined} createToken={createToken}
        onUseFreeToken={mainConnected ? tokenId => startMain('free', { tokenId }) : undefined}
        login={!mainConnected && !browserPhase && canUseAccountAuth && <>
          <Button size="md" disabled={loginBlocked} onClick={() => canConfirmNativeLogin ? signIn(true) : void startBrowserAuth(true)}
            icon={canConfirmNativeLogin ? undefined : <ExternalLink size={14} strokeWidth={1.75} />} aria-describedby={consentId}>
            {t('echoflowsihub.signInFree')}
          </Button>
          {mainLogin}
        </>}
        actions={<>
          {mainConnected && mainLogin}
          {!mainConnected && canConfirmNativeLogin && !browserPhase &&
            <Button size="sm" variant="secondary" disabled={loginBlocked} aria-describedby={consentId}
              icon={<ExternalLink size={14} strokeWidth={1.75} />} onClick={() => void startBrowserAuth(true)}>
              {t('echoflowApiOfficialLogin.browserAuthFree')}
            </Button>}
          {browserAuthLogin}
          <Button variant="secondary" size="sm" onClick={() => setCredentialEditor(true)}>
            {account ? t('echoflowApiOfficialLogin.updateToken') : t('echoflowApiOfficialLogin.manualBind')}
          </Button>
          {account && <Button variant="secondary" size="sm" icon={<Unlink size={14} strokeWidth={1.75} />}
            onClick={() => void disconnectAccount('main')} disabled={isWriting} loading={busy === 'disconnect'}>
            {t('echoflowApiOfficialLogin.unbind')}
          </Button>}
          {account && <p className="w-full text-xs text-[var(--color-text-secondary)]">{t('echoflowsihub.unbindHint')}</p>}
        </>}
        feedback={<>
          {browserPhase && <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="text-sm">{t(browserPhase === 'confirming'
              ? 'echoflowApiOfficialLogin.browserAuthConfirming' : 'echoflowApiOfficialLogin.browserAuthWaiting')}</span>
            {canResume &&
              <Button size="sm" variant="secondary" disabled={browserPhase === 'reopening'}
                icon={<ExternalLink size={14} strokeWidth={1.75} />} onClick={() => browserAuth.current?.resume()}>
                {t('echoflowApiOfficialLogin.browserAuthResume')}
              </Button>}
            <Button size="sm" variant="secondary" onClick={cancelBrowserAuth}>{t('common.cancel')}</Button>
            {canResume &&
              <p className="w-full text-xs leading-5 text-[var(--color-text-secondary)]">{t('echoflowApiOfficialLogin.browserAuthConsole')}</p>}
            {(browserPhase === 'reopenFailed' || browserPhase === 'popupBlocked') &&
              <p role="alert" className="w-full text-sm text-[var(--color-error)]">
                {t(browserPhase === 'popupBlocked' ? 'echoflowsihub.popupBlocked' : 'echoflowsihub.reopenFailed')}
              </p>}
          </div>}
          {account?.live === false && <p className="text-xs">{t('echoflowApiOfficialLogin.needsRelogin')}</p>}
          {credentialEditor && credentialForm}
          {busy === 'setup' && <span role="status">{t('echoflowsihub.confirming')}</span>}
          {messages(feedback.main)}
        </>}>
        {!mainConnected && !browserPhase && canUseAccountAuth &&
          <p id={consentId} className="text-xs leading-5 text-[var(--color-text-secondary)]">{t('echoflowsihub.keyConsent')}</p>}
        {mainConnected && <MainStationModels key={account.userId} account={account} busy={!!busy || !!login}
          otherLoginActive={dedicatedLoginActive} attempts={attempts} onCancelSetup={clearAttempt}
          onUseFree={(input, syncOnly) => startMain('free', input, syncOnly)}
          onUsePaid={() => startMain('paid')} onStart={onStart} />}
      </EchoFlowChannels>
    </div>
    {disconnectUser && accounts.dedicated?.userId === disconnectUser && (
      <ActionDialog open title={t('echoflowsihub.legacyDisconnect')} onClose={() => setDisconnectUser(undefined)}
        body={t('echoflowsihub.disconnectHint', { id: [endpointLabels.dedicated, disconnectUser].join(' · ') })}
        actions={[
          { label: t('common.cancel'), onClick: () => setDisconnectUser(undefined) },
          { label: t('echoflowsihub.legacyDisconnect'), variant: 'danger', onClick: () => {
            setDisconnectUser(undefined)
            void disconnectAccount('dedicated')
          } },
        ]} />
    )}
    {loginPane && (loginHost ? createPortal(loginPane, loginHost) : loginPane)}
  </>)
}

function formatStationAmount(value: number, symbol: string | undefined, tokens: boolean | undefined, fallback: Intl.NumberFormat): string {
  if (tokens) return String(Math.round(value))
  if (symbol !== undefined) return `${symbol}${value.toFixed(2)}`
  return fallback.format(value)
}
