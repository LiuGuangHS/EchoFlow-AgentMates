import { useEffect, useLayoutEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, PackageCheck } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useTranslation } from '@/i18n'
import { useUIStore } from '@/stores/uiStore'
import { useChatStore, usesNativeAgent } from '@/stores/chatStore'
import { MARKET_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useTeamStore } from '@/stores/teamStore'
import { cx } from '@/lib/cx'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SelectField } from '@/components/ui/SelectField'
import { PluginCapabilityList, PluginDetail } from '@/components/plugins/PluginDetail'
import { PluginList } from '@/components/plugins/PluginList'
import { usePluginStore } from '@/stores/pluginStore'
import { useConnectorStore } from '@/stores/connectorStore'
import { McpSettings } from '@/pages/McpSettings'
import { EXTENSION_PAGE_COLUMN } from '@/components/market/pageLayout'
import { Connectors } from '@/pages/Connectors'
import { Market } from '@/pages/Market'
import { ExpertMarket } from '@/components/expertMarket/ExpertMarket'
import { InstalledSkills } from '@/pages/InstalledSkills'
import { ExtensionListFeedback } from '@/components/skills/ExtensionListFeedback'
import { MarketplaceBrowser } from '@/components/plugins/MarketplaceBrowser'
import { ConnectorMarket } from '@/components/mainStationExt/ConnectorMarket'
import { ScenePlaybookMarket } from '@/components/mainStationExt/ScenePlaybookMarket'
import { getPhoneWorkspace, isPhoneWorkspaceMode, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { getSessionBrowsablePath } from '@/lib/sessionWorkspace'
import { publicAssetPath } from '@/lib/publicAsset'
import { isComposerReferenceVisible } from '@/lib/composerCapabilityVisibility'
import { useSessionStore } from '@/stores/sessionStore'
import { draftRuntimeKey, useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { useProviderStore } from '@/stores/providerStore'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { composerReferencesApi, mentionProviderId } from '@/api/composerReferences'
import { ComposerReferenceMenu } from '@/components/chat/ComposerReferenceMenu'
import { ComposerReferenceDetail } from '@/components/chat/ComposerReferenceDetail'
import { SearchField } from '@/components/ui/SearchField'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import type { ComposerMention } from '@/lib/composerMentions'
import type { ComposerReferenceCandidate } from '@/types/composerReference'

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

type ReferenceKind = ComposerReferenceCandidate['kind']

// The composer can queue a shortcut before the market tab mounts.
subscribeConnection(() => {
  if (!getPhoneWorkspace() && !isPhoneWorkspaceMode()) return
  const ui = useUIStore.getState()
  if (ui.pendingMarketTarget) ui.setPendingMarketTarget(null)
})

// A new port or a new connection on the same port can reuse every directory
// and item id. Retire the previous search, selection and pending reads together.
function useMarketScope() {
  const workspace = getPhoneWorkspace()
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  const owner = workspace ? connection : null
  const [scope, setScope] = useState({ workspace, owner, version: 0 })
  if (scope.workspace !== workspace || scope.owner !== owner) {
    setScope({ workspace, owner, version: scope.version + 1 })
  }
  return { workspace, version: scope.version, unavailable: workspace ? !workspace.connected : isPhoneWorkspaceMode() }
}

function capabilityNames(values?: string[]) {
  if (!Array.isArray(values)) return []
  const names = values.filter(name => typeof name === 'string').map(name => name.trim())
  return [...new Set(names.filter(Boolean))]
}

export function InstalledReferences({ kind }: { kind?: ReferenceKind }) {
  const t = useTranslation()
  const { workspace, version, unavailable } = useMarketScope()
  const session = useSessionStore(state => state.sessions.find(item => item.id === state.activeSessionId))
  const draft = useUIStore(state => state.newSessionDraft) ?? workspace?.newDraft
  const sessionDir = getSessionBrowsablePath(session)
  const sessionId = sessionDir ? session?.id : undefined
  const member = useTeamStore(state => !!sessionId && !!state.getMemberBySessionId(sessionId))
  const subagent = useTabStore(state => !!sessionId && state.tabs.some(tab => tab.sessionId === sessionId && tab.type === 'subagent'))
  const { native, engine, runId, launchDir } = useChatStore(useShallow(state => {
    const chat = sessionId ? state.sessions[sessionId] : undefined
    return {
      native: usesNativeAgent(chat),
      engine: chat?.antigravity,
      runId: chat?.runtimeSnapshot?.runId,
      launchDir: chat?.messages.length ? undefined : chat?.repositoryLaunchDraft?.workDir,
    }
  }))
  const localSkills = engine?.state === 'active' && engine.localSkills === true
  const bound = engine?.state === 'active' || engine?.state === 'pending' || engine?.state === 'resume'
  const useLaunchDir = !session?.messageCount && !bound && session?.workspaceState !== 'worktree_removed'
  const cwd = (useLaunchDir && launchDir) || sessionDir || draft?.workDir || ''
  // A draft retains its runtime selection when its launch directory changes.
  const runtimeKey = sessionId ?? (draft && draftRuntimeKey(draft.origin ?? draft.workDir))
  const selection = useSessionRuntimeStore(state => runtimeKey ? state.selections[runtimeKey] : undefined)
  const providerId = mentionProviderId(selection)
  const inheritedProvider = useProviderStore(state => providerId ? undefined : state.activeId)
  const lean = !!sessionId && session?.agentProfile === 'lean'
  if (unavailable) return null
  if (member || subagent || native || (bound && !localSkills)) {
    return <EmptyState title={t('settings.runtime.antigravity.unsupported')} />
  }
  const context = JSON.stringify([version, runtimeKey, cwd, providerId, inheritedProvider, lean, kind, localSkills, runId])
  return <ReferenceDirectory key={context} cwd={cwd} kind={kind} providerId={providerId} lean={lean} localSkills={localSkills} />
}

function ReferenceDirectory({ cwd, kind, providerId, lean, localSkills }: {
  cwd: string
  kind?: ReferenceKind
  providerId?: string
  lean: boolean
  localSkills: boolean
}) {
  const t = useTranslation()
  const [query, setQuery] = useState('')
  const [attempt, retry] = useReducer((value: number) => value + 1, 0)
  const [references, setReferences] = useState<ComposerReferenceCandidate[] | null>()
  const [selected, setSelected] = useState<ComposerMention | null>(null)
  useEffect(() => {
    let active = true
    setReferences(undefined)
    function load() {
      const directory = cwd || undefined
      if (localSkills) return composerReferencesApi.list(directory, undefined, undefined, 'antigravity')
      if (providerId || lean) return composerReferencesApi.list(directory, providerId, lean ? 'lean' : undefined)
      return composerReferencesApi.list(directory)
    }
    void load().then(({ skills, plugins }) => {
      if (!active) return
      // Hosts predating plugin mentions only return skills.
      const items = lean || localSkills ? skills : [...skills, ...(plugins ?? [])]
      setReferences(items.filter(item => (!kind || item.kind === kind) && isComposerReferenceVisible(item)))
    }).catch(() => {
      if (active) setReferences(null)
    })
    return () => { active = false }
  }, [cwd, kind, providerId, lean, localSkills, attempt])
  const search = t(kind === 'skill' ? 'settings.skills.searchLabel' : kind === 'plugin'
    ? 'extensions.searchPlugins' : 'mobile.workspace.searchExtensions')
  const plugin = selected?.kind === 'plugin'
    ? references?.find(item => item.kind === 'plugin' && item.id === selected.id)
    : undefined
  const skills = capabilityNames(plugin?.skillNames)
  const servers = capabilityNames(plugin?.mcpServerNames)
  const workspace = getPhoneWorkspace()
  const browseConnectors = workspace && (workspace.remote || !workspace.projectRoot) && (
    <Button variant="secondary" className="min-h-11" onClick={() => {
      setSelected(null)
      useUIStore.getState().setPendingMarketTarget({ section: 'connectors' })
      useTabStore.getState().openTab(MARKET_TAB_ID, t('sidebar.extensions'), 'market')
    }}>
      {t('chat.capabilities.connectorsBrowse')}
    </Button>
  )
  return <div className={cx(!kind && EXTENSION_PAGE_COLUMN, !kind && 'py-4', 'flex min-h-0 flex-col gap-3')}>
    {kind && <SettingsPageHeader title={t(kind === 'skill' ? 'settings.tab.skills' : 'settings.tab.plugins')}
      action={kind === 'plugin' && browseConnectors} />}
    <SearchField size="xl" value={query} onChange={setQuery} label={search} placeholder={search} clearLabel={t('common.clearSearch')} />
    {references === null ? (
      <ExtensionListFeedback error={t('chat.referencesLoadFailed')} retry={retry} />
    ) : (
      <ComposerReferenceMenu id="installed-references" embedded touch browseReferences cwd={cwd}
        references={references ?? []} referencesLoading={references === undefined}
        filter={query} onSelect={mention => setSelected({ ...mention, tokenOrdinal: 0 })} />
    )}
    {selected && plugin && (skills.length > 0 || servers.length > 0) ? (
      <MobileBottomSheet open onClose={() => setSelected(null)} closeLabel={t('common.close')}
        title={selected.label} panelClassName="[overflow-wrap:anywhere]" contentClassName="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-tertiary)]">
          {selected.icon && <img src={publicAssetPath(selected.icon)} alt="" className="h-5 w-5 shrink-0" />}
          {t('chat.referencePlugins')}
          <span className="font-mono">{plugin.id}</span>
        </div>
        {selected.description && <p className="whitespace-pre-wrap text-[13px] leading-6">{selected.description}</p>}
        {skills.length > 0 && <PluginCapabilityList kind="skills" items={skills} />}
        {servers.length > 0 && <PluginCapabilityList kind="mcpServers" items={servers} />}
        {browseConnectors}
      </MobileBottomSheet>
    ) : <ComposerReferenceDetail mention={selected} onClose={() => setSelected(null)} />}
  </div>
}

export function ExtensionMarket() {
  const { workspace, version, unavailable } = useMarketScope()
  if (unavailable) return null
  return <MarketPage key={version} workspace={workspace} />
}

function MarketPage({ workspace }: { workspace: PhoneWorkspace | null }) {
  const t = useTranslation()
  const [section, setSection] = useState<'plugins' | 'skills' | 'experts' | 'connectors' | 'scenes'>('plugins')
  const [managing, setManaging] = useState(false)
  const [managementView, setManagementView] = useState<ManagementView>('connectors')
  const [legacyMarketplace, setLegacyMarketplace] = useState(false)
  const [focusConnectorId, setFocusConnectorId] = useState<string>()
  const pendingTarget = useUIStore(state => state.pendingMarketTarget)
  const paired = !!workspace && (workspace.remote || !workspace.projectRoot)
  const showConnectors = paired && section === 'connectors'
  const installedSection = section === 'skills' ? 'skills' : 'plugins'
  // The shared catalog keeps its previous rows while refreshing. A paired
  // summary is valid only for the opening that fetched it.
  useLayoutEffect(() => {
    if (!showConnectors) return
    return () => useConnectorStore.setState({ items: [], error: null })
  }, [showConnectors])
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
          {!workspace && <p className="mt-1.5 text-[13px] leading-5 text-[var(--color-text-tertiary)]">{description}</p>}
        </div>
        {paired && <SegmentedControl label={t('extensions.sections')} className="min-h-11 [&_button]:min-h-11"
          value={showConnectors ? 'connectors' : 'plugins'} onChange={setSection} items={[
            { value: 'plugins', label: t('market.installedFilter.installed') },
            { value: 'connectors', label: t('mainStationExt.tabConnectors') },
          ]} />}
        {workspace && !paired && (
          <SegmentedControl
            label={t('extensions.sections')} className="min-h-11 [&_button]:min-h-11"
            value={installedSection} onChange={setSection}
            items={[
              { value: 'plugins', label: t('extensions.myPlugins') },
              { value: 'skills', label: t('extensions.mySkills') },
            ]}
          />
        )}
        {!workspace && <div className="flex min-w-0 flex-wrap items-center gap-2">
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
        </div>}
      </div>
    </header>
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Curated skill packages are not offered for now. Their catalog, lock
          file and installer stay in src/services/connectors, so restoring the
          previous featured row is a change to the skills branch below. */}
      {paired ? <>
        <div hidden={showConnectors} className="min-h-0 overflow-y-auto"><InstalledReferences /></div>
        {showConnectors && <Connectors readOnly focusConnectorId={focusConnectorId} onFocusHandled={() => setFocusConnectorId(undefined)} />}
      </> : workspace
        ? installedSection === 'skills' ? <InstalledSkills /> : <ManagedExtensions view="plugins" />
        : section === 'experts'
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
