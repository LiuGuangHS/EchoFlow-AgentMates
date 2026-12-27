import { useEffect, useState } from 'react'
import { ArrowLeft, PackageCheck } from 'lucide-react'
import { useTranslation } from '@/i18n'
import { useUIStore } from '@/stores/uiStore'
import { cx } from '@/lib/cx'
import { Button } from '@/components/ui/Button'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SelectField } from '@/components/ui/SelectField'
import { PluginDetail } from '@/components/plugins/PluginDetail'
import { PluginList } from '@/components/plugins/PluginList'
import { usePluginStore } from '@/stores/pluginStore'
import { McpSettings } from '@/pages/McpSettings'
import { EXTENSION_PAGE_COLUMN } from '@/components/market/pageLayout'
import { Connectors } from '@/pages/Connectors'
import { Market } from '@/pages/Market'
import { ExpertMarket } from '@/components/expertMarket/ExpertMarket'
import { InstalledSkills } from '@/pages/InstalledSkills'
import { MarketplaceBrowser } from '@/components/plugins/MarketplaceBrowser'
import { ConnectorMarket } from '@/components/mainStationExt/ConnectorMarket'
import { ScenePlaybookMarket } from '@/components/mainStationExt/ScenePlaybookMarket'

type ManagementView = 'connectors' | 'plugins' | 'mcp'

function ManagedExtensions({ view }: { view: ManagementView }) {
  const selected = usePluginStore(state => state.selectedPlugin)
  if (view === 'connectors') return <Connectors management />
  return <div className="min-h-0 flex-1 overflow-y-auto">
    <div className={cx(EXTENSION_PAGE_COLUMN, 'pb-10 pt-5')}>
      {view === 'mcp' ? <McpSettings /> : selected ? <PluginDetail /> : <PluginList />}
    </div>
  </div>
}

export function ExtensionMarket() {
  const t = useTranslation()
  const [section, setSection] = useState<'plugins' | 'skills' | 'experts' | 'connectors' | 'scenes'>('plugins')
  const [managing, setManaging] = useState(false)
  const [managementView, setManagementView] = useState<ManagementView>('connectors')
  const [legacyMarketplace, setLegacyMarketplace] = useState(false)
  const [focusConnectorId, setFocusConnectorId] = useState<string>()
  const pendingTarget = useUIStore(state => state.pendingMarketTarget)
  // The composer's + menu opens the market at a section, or straight at one
  // connector's detail. Consumed once, so reopening the tab later starts fresh.
  useEffect(() => {
    if (!pendingTarget) return
    setSection(pendingTarget.section)
    setManaging(false)
    setLegacyMarketplace(false)
    setFocusConnectorId(pendingTarget.connectorId)
    useUIStore.getState().setPendingMarketTarget(null)
  }, [pendingTarget])
  const managedSection = section === 'plugins' || section === 'skills'
  const myLabel = t(section === 'plugins' ? 'extensions.myPlugins' : section === 'skills' ? 'extensions.mySkills' : 'expertMarket.tabLabel')
  const description = section === 'plugins'
    ? t(managing ? 'extensions.manageHint' : 'extensions.pluginsSubtitle')
    : section === 'skills'
      ? t(managing ? 'settings.skills.description' : 'market.subtitle')
      : section === 'experts'
        ? t('expertMarket.subtitle')
        : t(section === 'connectors' ? 'mainStationExt.connectorsSubtitle' : 'mainStationExt.scenesSubtitle')
  return <section className="flex h-full min-h-0 flex-col bg-[var(--color-surface)]">
    {/* The only page head on this surface: the market and the installed lists
        below render straight into the column, without a title of their own. */}
    <header className="shrink-0 border-b border-[var(--color-border)]">
      <div className={cx(EXTENSION_PAGE_COLUMN, 'flex flex-wrap items-end gap-x-6 gap-y-3 pb-4 pt-7')}>
        <div className="min-w-0 flex-1">
          <h1 className="text-[22px] font-semibold leading-[30px] text-[var(--color-text-primary)]">{managing && managedSection ? myLabel : t('sidebar.extensions')}</h1>
          <p className="mt-1.5 text-[13px] leading-5 text-[var(--color-text-tertiary)]">{description}</p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {managing && section === 'plugins' && (
            <SelectField<ManagementView> size="md" label={t('extensions.manageType')} labelHidden
              value={managementView} onChange={setManagementView} options={[
                { value: 'connectors', label: t('mainStationExt.tabConnectors') },
                { value: 'plugins', label: t('settings.tab.plugins') },
                { value: 'mcp', label: t('settings.mcp.title') },
              ]} />
          )}
          <SegmentedControl label={t('extensions.sections')} value={section} onChange={(next) => { setSection(next); if (!managedSection || next === 'experts' || next === 'connectors' || next === 'scenes') setManaging(false) }} items={[{ value: 'plugins', label: t('extensions.plugins') }, { value: 'skills', label: t('extensions.skills') }, { value: 'experts', label: t('expertMarket.tabLabel') }, { value: 'connectors', label: t('mainStationExt.tabConnectors') }, { value: 'scenes', label: t('mainStationExt.tabScenes') }]} />
          {!managing && section === 'plugins' && <Button size="base" variant="secondary" onClick={() => setLegacyMarketplace(value => !value)}>
            {legacyMarketplace ? t('extensions.plugins') : t('settings.plugins.marketplacesTitle')}
          </Button>}
          {managedSection && <Button size="base" variant="secondary" icon={managing ? <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" /> : <PackageCheck size={14} strokeWidth={1.75} aria-hidden="true" />} onClick={() => {
            setManaging(value => !value)
            setManagementView('connectors')
            setLegacyMarketplace(false)
          }}>
            {managing ? t('extensions.browse') : myLabel}
          </Button>}
        </div>
      </div>
    </header>
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Curated skill packages are not offered for now. Their catalog, lock
          file and installer stay in src/services/connectors, so restoring the
          previous featured row is a change to the skills branch below. */}
      {section === 'experts'
        ? <ExpertMarket />
        : section === 'connectors'
          ? <ConnectorMarket />
          : section === 'scenes'
            ? <ScenePlaybookMarket />
            : managing
        ? section === 'plugins' ? <ManagedExtensions view={managementView} /> : <InstalledSkills />
        : section === 'plugins'
          ? legacyMarketplace
            ? <MarketplaceBrowser />
            : <Connectors key="catalog" mode="plugins" focusConnectorId={focusConnectorId} onFocusHandled={() => setFocusConnectorId(undefined)} />
          : <Market />}
    </div>
  </section>
}
