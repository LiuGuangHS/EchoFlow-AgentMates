import { useCallback, useEffect, useId, useState } from 'react'
import { ChevronLeft, ChevronRight, Lock, Server, Smartphone, Unplug, UserRound, type LucideIcon } from 'lucide-react'
import { TranslationOverrides, useTranslation, type TranslationKey } from '@/i18n'
import { useMobileBackStep } from '@/components/mobile/MobileTopBar'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useUIStore } from '@/stores/uiStore'
import { useProviderStore } from '@/stores/providerStore'
import { SettingsGroup, SettingsRow, SettingsSection } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { clearStoredH5Connection, getServerBaseUrl } from '@/lib/desktopRuntime'
import { ProviderSettings } from './ProviderSettings'
import { H5GeneralSettings } from './H5GeneralSettings'
import { ActivitySettings } from '../ActivitySettings'

type DetailPage = 'providers' | 'activity' | null
function detailPage(tab: string | null, showActivity: boolean): DetailPage {
  if (tab === 'providers') return tab
  return showActivity && tab === 'activity' ? tab : null
}

/**
 * The settings a computer keeps that a phone can see but not change: they
 * touch the computer itself (its MCP servers, its screen, its H5 door), so the
 * server only lets the computer edit them. Listing them says they exist and
 * where to change them, instead of leaving the phone unaware of them.
 */
const DESKTOP_ONLY_SETTINGS: TranslationKey[] = [
  'settings.tab.h5Access',
  'settings.tab.mcp',
  'settings.tab.skills',
  'settings.tab.plugins',
  'settings.tab.agents',
  'settings.tab.memory',
  'settings.tab.adapters',
  'settings.tab.computerUse',
  'settings.tab.voice',
]

const PHONE_COPY = {
  'h5Settings.browserOnly': 'mobile.workspace.appearanceHint',
  'h5Settings.agentPreferencesHint': 'mobile.workspace.preferencesHint',
  'h5Settings.providerPrivacy': 'mobile.workspace.providerPrivacy',
  'h5Settings.credentialRequired': 'mobile.workspace.credentialRequired',
} as const

export function H5Settings() {
  const workspace = getPhoneWorkspace()
  if (!workspace) return <SettingsPages />
  return (
    <TranslationOverrides.Provider value={PHONE_COPY}>
      <SettingsPages
        showActivity={!workspace.projectRoot}
        onPhoneSettings={() => workspace.navigate('settings')}
      />
    </TranslationOverrides.Provider>
  )
}

function SettingsEntry({ icon: Icon, title, description, onClick }: {
  icon: LucideIcon
  title: string
  description: string
  onClick: () => void
}) {
  const titleId = useId()
  const descriptionId = useId()
  return (
    <button
      type="button"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onClick={onClick}
      className="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] active:bg-[var(--color-surface-hover)]"
    >
      <Icon size={22} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-secondary)]" />
      <span className="min-w-0 flex-1">
        <span id={titleId} className="block text-[14px] font-semibold text-[var(--color-text-primary)]">{title}</span>
        <span id={descriptionId} className="mt-1 block text-xs text-[var(--color-text-tertiary)]">{description}</span>
      </span>
      <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
    </button>
  )
}

function SettingsPages({ onPhoneSettings, showActivity = true }: {
  onPhoneSettings?: () => void
  showActivity?: boolean
}) {
  const t = useTranslation()
  const pending = useUIStore((state) => state.pendingSettingsTab)
  const providerName = useProviderStore((state) => (
    state.providers.find((provider) => provider.id === state.activeId)?.name ?? null
  ))
  const fetchProviders = useProviderStore((state) => state.fetchProviders)
  // Settings always opens on the list. Each detail page is a step into it,
  // kept here rather than in the remembered settings tab, so coming back to
  // Settings later starts from the list again. An explicit link still lands
  // directly on the requested page.
  const [page, setPage] = useState<DetailPage>(() => detailPage(pending, showActivity))

  useEffect(() => {
    if (!pending) return
    setPage(detailPage(pending, showActivity))
    useUIStore.getState().setPendingSettingsTab(null)
  }, [pending, showActivity])

  useEffect(() => {
    void fetchProviders().catch(() => undefined)
  }, [fetchProviders])

  const openList = useCallback(() => setPage(null), [])
  useMobileBackStep(page !== null, openList)

  if (page) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--color-surface)]">
        <div className="shrink-0 border-b border-[var(--color-border)] px-1 py-1">
          <Button
            variant="ghost"
            size="lg"
            icon={<ChevronLeft size={18} strokeWidth={1.75} aria-hidden="true" />}
            onClick={openList}
          >
            {t('h5Settings.allSettings')}
          </Button>
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-5">
          {page === 'providers' ? <ProviderSettings browserMode /> : <ActivitySettings browserMode />}
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-[var(--color-surface)] px-4 py-5">
      <SettingsGroup>
        {onPhoneSettings && (
          <SettingsEntry
            icon={Smartphone}
            title={t('mobile.workspace.phoneSettings')}
            description={t('mobile.workspace.phoneSettingsHint')}
            onClick={onPhoneSettings}
          />
        )}
        {showActivity && (
          <SettingsEntry
            icon={UserRound}
            title={t('settings.tab.activity')}
            description={t('settings.activity.entryDescription')}
            onClick={() => setPage('activity')}
          />
        )}
      </SettingsGroup>

      {!onPhoneSettings && <BrowserConnection />}

      <SettingsSection title={t('settings.tab.providers')}>
        <SettingsGroup>
          <button
            type="button"
            data-testid="h5-settings-providers"
            onClick={() => setPage('providers')}
            className="flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] active:bg-[var(--color-surface-hover)]"
          >
            <Server size={18} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-secondary)]" />
            <span className="min-w-0 flex-1 truncate text-[14px] text-[var(--color-text-primary)]">{t('h5Settings.activeProvider')}</span>
            <span className="max-w-[45%] truncate text-[13px] text-[var(--color-text-tertiary)]">{providerName ?? ''}</span>
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
          </button>
        </SettingsGroup>
      </SettingsSection>

      <H5GeneralSettings />

      {!onPhoneSettings && (
        <SettingsSection title={t('h5Settings.desktopOnly')} description={t('h5Settings.desktopOnlyHint')}>
          <SettingsGroup data-testid="h5-settings-desktop-only">
            {DESKTOP_ONLY_SETTINGS.map((key) => (
              <div key={key} className="flex min-h-11 items-center gap-3 px-4 text-[14px] text-[var(--color-text-tertiary)]">
                <span className="min-w-0 flex-1 truncate">{t(key)}</span>
                <Lock size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
              </div>
            ))}
          </SettingsGroup>
        </SettingsSection>
      )}
    </div>
  )
}

function BrowserConnection() {
  const t = useTranslation()
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const host = (() => {
    try {
      return new URL(getServerBaseUrl()).host
    } catch {
      return getServerBaseUrl()
    }
  })()

  return (
    <>
      <SettingsSection title={t('h5Settings.connection')}>
        <SettingsGroup>
          <SettingsRow title={t('h5Settings.connectedTo')} description={<span className="font-mono">{host}</span>}>
            <Button
              variant="danger-ghost"
              size="md"
              icon={<Unplug size={16} strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => setConfirmDisconnect(true)}
            >
              {t('h5Settings.disconnect')}
            </Button>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={() => {
          clearStoredH5Connection()
          window.location.reload()
        }}
        title={t('h5Settings.disconnect')}
        body={t('h5Settings.disconnectBody')}
        confirmLabel={t('h5Settings.disconnect')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
      />
    </>
  )
}
