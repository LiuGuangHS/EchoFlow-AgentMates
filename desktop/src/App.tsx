import { DeepLinkConfigImport } from './components/settings/ConfigImportModal'
import { AppShell } from './components/layout/AppShell'
import { useScheduledTaskDesktopNotifications } from './hooks/useScheduledTaskDesktopNotifications'
import { installDesktopNotificationNavigation } from './lib/desktopNotificationNavigation'
import { useEffect } from 'react'
import { RemoteAccessGate } from './pages/RemoteAccess'
import { isPublicAccessRuntime } from './lib/publicAccessRuntime'
import { useChatStore } from './stores/chatStore'
import { installHiddenSessionRelease } from './stores/hiddenSessionRelease'
import { installSessionTabLimit } from './stores/sessionTabLimit'
import { useMobileShellLayout } from './components/mobile/mobileShellLayout'
import { isDesktopRuntime } from './lib/desktopRuntime'
import { getPhoneWorkspace } from './lib/phoneWorkspace'
import { usePowerSettingsStore } from './stores/powerSettingsStore'
import { useIdlePowerStore } from './stores/idlePowerStore'
import { IdlePowerStatus } from './components/power/IdlePowerStatus'
import { getTraceLaunchRequest } from '@/lib/traceLaunch'
import { TraceSession } from '@/pages/TraceSession'
import { RemoteHostBoundary } from '@/components/remote/RemoteHostBoundary'
import { ThemeHost } from '@/features/theme/ThemeHost'
import { ModalCloseLabelContext } from '@/components/ui/Modal'
import { useTranslation } from '@/i18n'

export function App() {
  const translate = useTranslation()
  const launch = getTraceLaunchRequest()
  const standalone = launch.windowMode && !!launch.sessionId
  const page = launch.windowMode && launch.sessionId
    ? <div className="flex h-screen min-h-0 flex-col overflow-hidden"><TraceSession sessionId={launch.sessionId} standalone /></div>
    : <ConnectedApp />
  const content = <><ThemeHost standalone={standalone} />{page}</>
  const surface = isPublicAccessRuntime()
    ? <RemoteAccessGate>{content}</RemoteAccessGate>
    : standalone ? content : <RemoteHostBoundary>{content}</RemoteHostBoundary>
  return <ModalCloseLabelContext.Provider value={translate('common.close')}>{surface}</ModalCloseLabelContext.Provider>
}

function ConnectedApp() {
  useScheduledTaskDesktopNotifications()
  useEffect(() => {
    if (isDesktopRuntime()) void usePowerSettingsStore.getState().restore().catch(() => {})
  }, [])
  useEffect(() => {
    if (!isDesktopRuntime()) return
    let cleanup: (() => void) | undefined
    let cancelled = false
    useIdlePowerStore.getState().start().then(unlisten => {
      if (cancelled) unlisten()
      else cleanup = unlisten
    }).catch(() => {})
    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [])
  const layout = useMobileShellLayout(isDesktopRuntime())
  const shellLayout = getPhoneWorkspace() ? 'desktop' : layout
  useEffect(
    () => installHiddenSessionRelease(useChatStore, {
      scope: shellLayout === 'desktop' ? 'open-tabs' : 'active-tab',
    }),
    [shellLayout],
  )
  // Phones and tablets keep one page on screen; their tabs are only a way back.
  useEffect(
    () => (shellLayout === 'desktop' ? installSessionTabLimit() : undefined),
    [shellLayout],
  )
  useEffect(() => {
    let cleanup: (() => void) | undefined
    let cancelled = false
    installDesktopNotificationNavigation()
      .then((fn) => {
        if (cancelled) {
          fn()
        } else {
          cleanup = fn
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [])
  return <><AppShell /><IdlePowerStatus /><DeepLinkConfigImport /></>
}
