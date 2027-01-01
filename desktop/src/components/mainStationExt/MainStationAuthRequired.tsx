import { connectionSignal } from '@/api/connectionLifetime'
import { useMobileShellLayout } from '@/components/mobile/mobileShellLayout'
import { Button } from '@/components/ui/Button'
import { ErrorState } from '@/components/ui/ErrorState'
import { useTranslation } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import { supportsSiHubSignIn, usesPairedProviderApi } from '@/lib/providerModels'
import { useProviderStore } from '@/stores/providerStore'
import { SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'

export function isMainStationAuthRequired(error: unknown) {
  const candidate = error as { status?: number; body?: { error?: string; code?: string }; code?: string } | null
  const code = candidate?.body?.error ?? candidate?.body?.code ?? candidate?.code
  return code === 'MAIN_STATION_AUTH_REQUIRED' || code === 'EXPERT_MARKET_AUTH_REQUIRED' ||
    code === 'auth_required' || (candidate?.status === 401 && code !== 'desktop_only')
}

function supportsMainSettings(state = useProviderStore.getState()) {
  return supportsSiHubSignIn() && !usesPairedProviderApi(state.providers)
}

// Settings consumes the pending tab before its asynchronous account cards mount.
// Follow the same localized row title as Settings search for this visit only.
function focusMainSettings(title: string, owner: AbortSignal) {
  const focus = () => {
    if (owner.aborted || useTabStore.getState().activeTabId !== SETTINGS_TAB_ID) return cancel()
    const { pendingSettingsTab, activeSettingsTab } = useUIStore.getState()
    if (pendingSettingsTab === 'providers') return
    if (pendingSettingsTab || activeSettingsTab !== 'providers' || !supportsMainSettings()) return cancel()
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-setting-title]'))
      .find(row => row.dataset.settingTitle === title && !row.closest('[inert], [hidden]'))
    const action = card?.querySelector<HTMLElement>('button:not(:disabled, [aria-disabled="true"])')
    if (!action) return
    cancel()
    card?.scrollIntoView?.({ block: 'center' })
    action.focus({ preventScroll: true })
  }
  const observer = new MutationObserver(focus)
  const unsubscribe = useUIStore.subscribe(focus)
  const unsubscribeTab = useTabStore.subscribe(focus)
  const timer = window.setTimeout(cancel, 3000)
  function cancel() {
    observer.disconnect()
    unsubscribe()
    unsubscribeTab()
    window.clearTimeout(timer)
    owner.removeEventListener('abort', cancel)
    document.removeEventListener('pointerdown', cancel, true)
    document.removeEventListener('keydown', cancel, true)
  }
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['disabled', 'aria-disabled', 'inert', 'hidden'] })
  owner.addEventListener('abort', cancel, { once: true })
  document.addEventListener('pointerdown', cancel, true)
  document.addEventListener('keydown', cancel, true)
  focus()
}

export function MainStationAuthRequired({ expert = false, onRetry }: { expert?: boolean; onRetry: () => void }) {
  const t = useTranslation()
  const owner = connectionSignal()
  const layout = useMobileShellLayout(getDesktopHost().isDesktop)
  const canOpen = useProviderStore(supportsMainSettings)
  const openSettings = () => {
    if (owner.aborted || !supportsMainSettings()) return
    useUIStore.getState().setPendingSettingsTab('providers')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
    focusMainSettings(t('echoflowsihub.main'), owner)
  }
  return (
    <ErrorState
      title={t(expert ? 'expertMarket.authRequired' : 'mainStationExt.authRequired')}
      detail={canOpen && layout === 'desktop' && (
        <Button size="sm" variant="primary" onClick={openSettings}>{t('echoflowsihub.openMainSettings')}</Button>
      )}
      onRetry={onRetry}
      retryLabel={t(expert ? 'expertMarket.retry' : 'mainStationExt.retry')}
    />
  )
}
