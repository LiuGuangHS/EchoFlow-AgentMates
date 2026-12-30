import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  CircleCheck,
  ListChecks,
  Puzzle,
  RefreshCw,
  RotateCw,
  Store,
  ToggleLeft,
  ToggleRight,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import { PluginBatchError, usePluginStore, type PluginActionTarget } from '../../stores/pluginStore'
import { connectionSignal } from '../../api/connectionLifetime'
import { useSessionStore } from '../../stores/sessionStore'
import { useTranslation } from '../../i18n'
import { useUIStore } from '../../stores/uiStore'
import { cx } from '@/lib/cx'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Checkbox } from '@/components/ui/Checkbox'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { LoadingState } from '@/components/ui/LoadingState'
import { SearchField } from '@/components/ui/SearchField'
import type { PluginSummary } from '../../types/plugin'
import { useExtensionList } from '@/components/skills/useExtensionWorkspace'
import { ExtensionListFeedback } from '@/components/skills/ExtensionListFeedback'
import { canMutatePlugin, PluginStatus } from '@/components/plugins/PluginStatus'

type PluginBucket = 'attention' | 'enabled' | 'disabled'
type BatchAction = 'enable' | 'disable'

type BatchConfirmation = {
  action: BatchAction
  targets: PluginActionTarget[]
  keys: string[]
  names: string
  cwd?: string
  sessionId?: string
  owner: AbortSignal
  version: number
}

function activeSession(state: ReturnType<typeof useSessionStore.getState>) {
  return state.sessions.find(session => session.id === state.activeSessionId)
}

export function PluginList() {
  const {
    plugins,
    pluginsContext,
    marketplaces,
    summary,
    lastReloadSummary,
    isLoading,
    isDetailLoading,
    isApplying,
    error,
    fetchPlugins,
    fetchPluginDetail,
    clearSelection: cancelDetail,
    reloadPlugins,
    bulkEnablePlugins,
    bulkDisablePlugins,
  } = usePluginStore()
  const owner = connectionSignal()
  const {
    cwd: currentWorkDir, activeSessionId, readOnly, available,
    searchQuery, setSearchQuery, refresh, openDetail, retry, detailRequested,
  } = useExtensionList('plugins', fetchPlugins, usePluginStore.getState, owner)
  const addToast = useUIStore((s) => s.addToast)
  const t = useTranslation()
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set())
  const [batch, setBatch] = useState<BatchConfirmation | null>(null)
  const contextVersion = useRef(0)

  useEffect(() => {
    if (readOnly) return
    // Observe each transition, including a switch away and back in one render.
    const invalidate = () => {
      contextVersion.current++
      setBatch(null)
      setSelectedKeys(new Set())
    }
    const unsubscribeSession = useSessionStore.subscribe((next, previous) => {
      if (next.activeSessionId === previous.activeSessionId && next.sessions === previous.sessions) return
      const before = activeSession(previous)
      const after = activeSession(next)
      if (next.activeSessionId !== previous.activeSessionId || before?.workDir !== after?.workDir ||
        before?.projectPath !== after?.projectPath) invalidate()
    })
    const unsubscribeList = usePluginStore.subscribe((next, previous) => {
      if (next.pluginsContext !== previous.pluginsContext) return invalidate()
      if (next.error) setBatch(null)
      if (next.plugins === previous.plugins) return
      const selectable = new Set(next.plugins.filter(canMutatePlugin).map(selectionKey))
      setBatch(current => current?.keys.every(key => selectable.has(key)) ? current : null)
      setSelectedKeys(current => {
        const retained = new Set([...current].filter(key => selectable.has(key)))
        return retained.size === current.size ? current : retained
      })
    })
    owner.addEventListener('abort', invalidate)
    return () => {
      contextVersion.current++
      unsubscribeSession()
      unsubscribeList()
      owner.removeEventListener('abort', invalidate)
    }
  }, [owner, readOnly])

  const query = readOnly ? searchQuery.trim().toLocaleLowerCase() : ''
  const visiblePlugins = useMemo(() => {
    if (!query) return plugins
    return plugins.filter(plugin =>
      [plugin.name, plugin.id, plugin.description, plugin.marketplace].some(field =>
        field?.toLocaleLowerCase().includes(query),
      ),
    )
  }, [plugins, query])

  const grouped = useMemo(() => {
    const buckets: Record<PluginBucket, PluginSummary[]> = {
      attention: [],
      enabled: [],
      disabled: [],
    }

    for (const plugin of visiblePlugins) {
      if (plugin.hasErrors) {
        buckets.attention.push(plugin)
      } else if (plugin.enabled) {
        buckets.enabled.push(plugin)
      } else {
        buckets.disabled.push(plugin)
      }
    }

    return buckets
  }, [visiblePlugins])

  const selectedPlugins = useMemo(
    () => plugins.filter(plugin => selectedKeys.has(selectionKey(plugin)) && canMutatePlugin(plugin)),
    [plugins, selectedKeys],
  )
  const enableCandidates = useMemo(
    () => selectedPlugins.filter((plugin) => !plugin.enabled),
    [selectedPlugins],
  )
  const disableCandidates = useMemo(
    () => selectedPlugins.filter((plugin) => plugin.enabled),
    [selectedPlugins],
  )

  const warnAboutReload = (sessionId?: string, saved?: string) => {
    const { refreshWarning, lastSessionReload: receipt, lastReloadSummary: summary, error } = usePluginStore.getState()
    let message = error
    if (refreshWarning) {
      message = t('settings.plugins.reloadWarning', { message: refreshWarning })
    } else if (receipt?.reason === 'not_running') {
      message = t('settings.mcp.toast.syncNotRunning')
    } else if (receipt?.reason === 'failed' || receipt?.error) {
      message = t('settings.mcp.toast.syncFailed', { error: receipt.error || t('common.error') })
    } else if (sessionId && receipt?.applied !== true) {
      message = t('settings.mcp.toast.syncUnconfirmed')
    } else if (receipt?.errors || summary?.errors) {
      message = t('settings.plugins.errorCount', { count: String(receipt?.errors || summary?.errors) })
    }
    if (message) addToast({ type: 'warning', message: saved ? `${saved} · ${message}` : message })
    return !!message
  }

  const handleReload = async () => {
    if (readOnly) return
    const version = contextVersion.current
    const sessionId = activeSessionId || undefined
    try {
      const reloadSummary = await reloadPlugins(currentWorkDir, sessionId)
      if (owner.aborted || version !== contextVersion.current || warnAboutReload(sessionId)) return
      addToast({
        type: reloadSummary.errors > 0 ? 'warning' : 'success',
        message: t('settings.plugins.reloadToast', {
          enabled: String(reloadSummary.enabled),
          skills: String(reloadSummary.skills),
          errors: String(reloadSummary.errors),
        }),
      })
    } catch (err) {
      if (owner.aborted || version !== contextVersion.current) return
      addToast({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const togglePluginSelection = (key: string, selected: boolean) => {
    setBatch(null)
    setSelectedKeys((current) => {
      const next = new Set(current)
      if (selected) {
        next.add(key)
      } else {
        next.delete(key)
      }
      return next
    })
  }

  const clearSelection = () => {
    setBatch(null)
    setSelectedKeys(new Set())
  }

  const openBatch = (action: BatchAction) => {
    const items = action === 'enable' ? enableCandidates : disableCandidates
    setBatch({
      action, targets: items.map(({ id, scope }) => ({ id, scope })),
      keys: items.map(selectionKey), names: formatPluginNames(items), cwd: currentWorkDir,
      sessionId: activeSessionId || undefined, owner, version: contextVersion.current,
    })
  }

  const handleBatchConfirm = async () => {
    if (readOnly || !batch) return
    setBatch(null)
    const { action, targets, keys, cwd, sessionId } = batch
    const current = () => !batch.owner.aborted && batch.version === contextVersion.current
    const state = usePluginStore.getState()
    if (!current() || state.isLoading || state.isApplying || state.error ||
      (state.pluginsContext !== null && state.pluginsContext !== (cwd ?? ''))) return
    const selectable = new Set(state.plugins.filter(canMutatePlugin).map(selectionKey))
    if (!targets.length || !keys.every(key => selectable.has(key) && selectedKeys.has(key))) return

    const discard = (count: number) => {
      setSelectedKeys((current) => {
        const next = new Set(current)
        for (const key of keys.slice(0, count)) next.delete(key)
        return next
      })
    }
    const saved = (count: number) =>
      `${t(action === 'enable' ? 'settings.plugins.status.enabled' : 'settings.plugins.status.disabled')} ${count}`
    try {
      const changed = action === 'enable'
        ? await bulkEnablePlugins(targets, cwd, sessionId)
        : await bulkDisablePlugins(targets, cwd, sessionId)

      if (!current()) return
      discard(keys.length)
      if (warnAboutReload(sessionId, saved(changed))) return
      addToast({
        type: 'success',
        message: t(action === 'enable' ? 'settings.plugins.bulkEnableToast' : 'settings.plugins.bulkDisableToast', {
          count: String(changed),
        }),
      })
    } catch (err) {
      if (!current()) return
      if (err instanceof PluginBatchError) {
        // Only an explicit refusal and the unsent tail remain eligible for retry.
        discard(err.appliedCount + (err.unconfirmed ? 1 : 0))
        const target = targets[err.appliedCount]!
        const reason = err.unconfirmed ? t('remoteHost.syncUnknown') : err.message
        const message = [err.appliedCount ? saved(err.appliedCount) : null, target.id, reason].filter(Boolean).join(' · ')
        addToast({ type: err.unconfirmed ? 'warning' : 'error', message })
        if (err.appliedCount) warnAboutReload(sessionId)
        return
      }
      addToast({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (!available) return null
  if (isLoading || (readOnly && pluginsContext !== currentWorkDir)) {
    return <LoadingState label={t('common.loading')} labelHidden />
  }
  if (readOnly && isDetailLoading) {
    return <ExtensionListFeedback backLabel={t('settings.plugins.back')} onBack={cancelDetail} />
  }

  if (error && !readOnly) {
    return <ErrorState title={error} retryLabel={t('settings.plugins.refresh')} onRetry={refresh} />
  }
  const failure = error && <ExtensionListFeedback error={error} retry={retry} />
  if (failure && !detailRequested) return failure

  if (plugins.length === 0) {
    return (
      <EmptyState
        icon={<Puzzle size={20} strokeWidth={1.75} aria-hidden="true" />}
        title={t('settings.plugins.empty')}
        description={readOnly ? undefined : t('settings.plugins.emptyHint')}
        className={readOnly ? '[&_button]:min-h-11' : undefined}
        action={{ label: t('settings.plugins.refresh'), onClick: refresh }}
      />
    )
  }

  return (
    <div className={cx('flex min-w-0 flex-col gap-6', readOnly && '[overflow-wrap:anywhere] [&_button]:min-h-11')}>
      {failure}
      <div className="flex flex-col gap-3">
        <div className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-4">
          <SummaryCard
            label={t('settings.plugins.summary.total')}
            value={String(summary?.total ?? plugins.length)}
            icon={Puzzle}
          />
          <SummaryCard
            label={t('settings.plugins.summary.enabled')}
            value={String(summary?.enabled ?? plugins.filter((plugin) => plugin.enabled).length)}
            icon={CircleCheck}
          />
          <SummaryCard
            label={t('settings.plugins.summary.attention')}
            value={String(plugins.filter(plugin => plugin.hasErrors).length)}
            icon={TriangleAlert}
          />
          {readOnly ? (
            <SummaryCard
              label={t('settings.plugins.status.disabled')}
              value={String(plugins.filter(plugin => !plugin.enabled).length)}
              icon={ToggleLeft}
            />
          ) : (
            <SummaryCard
              label={t('settings.plugins.summary.marketplaces')}
              value={String(summary?.marketplaceCount ?? marketplaces.length)}
              icon={Store}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {readOnly ? (
            <SearchField
              size="xl"
              containerClassName="min-w-[9rem] flex-1"
              label={t('extensions.searchPlugins')}
              placeholder={t('extensions.searchPlugins')}
              value={searchQuery}
              onChange={setSearchQuery}
              clearLabel={t('common.clearSearch')}
            />
          ) : (
            <p className="min-w-0 flex-1 text-xs text-[var(--color-text-tertiary)]">
              {lastReloadSummary && t('settings.plugins.lastReload', {
                enabled: String(lastReloadSummary.enabled),
                skills: String(lastReloadSummary.skills),
                errors: String(lastReloadSummary.errors),
              })}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              size="base"
              icon={<RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />}
              onClick={refresh}
            >
              {t('settings.plugins.refresh')}
            </Button>
            {!readOnly && (
              <Button
                size="base"
                icon={<RotateCw size={14} strokeWidth={1.75} aria-hidden="true" />}
                onClick={handleReload}
                loading={isApplying}
              >
                {t('settings.plugins.apply')}
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Batch selection: one quiet bar, filled only while something is picked. */}
      {!readOnly && (
        <div
          className={cx(
            'flex flex-col gap-2 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between',
            selectedPlugins.length > 0 ? 'bg-[var(--color-surface-selected)]' : 'bg-[var(--color-surface-container-lowest)]',
          )}
        >
          <div className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--color-text-secondary)]">
            <ListChecks className="flex-shrink-0 text-[var(--color-text-tertiary)]" size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="font-medium text-[var(--color-text-primary)]">
              {t('settings.plugins.selectionCount', { count: String(selectedPlugins.length) })}
            </span>
            {selectedPlugins.length > 0 && (
              <Button variant="ghost" size="sm" onClick={clearSelection}>
                {t('settings.plugins.clearSelection')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <Button
              size="sm"
              icon={<ToggleRight size={14} strokeWidth={1.75} aria-hidden="true" />}
              disabled={enableCandidates.length === 0 || isApplying}
              onClick={() => openBatch('enable')}
            >
              {t('settings.plugins.enableSelected')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<ToggleLeft size={14} strokeWidth={1.75} aria-hidden="true" />}
              disabled={disableCandidates.length === 0 || isApplying}
              onClick={() => openBatch('disable')}
            >
              {t('settings.plugins.disableSelected')}
            </Button>
          </div>
        </div>
      )}

      {visiblePlugins.length === 0 && <EmptyState title={t('extensions.empty')} />}
      {(['attention', 'enabled', 'disabled'] as const).map(bucket => renderGroup(bucket, grouped[bucket], {
        onOpen: id => openDetail(() => fetchPluginDetail(id, currentWorkDir)),
        t,
        selectedKeys,
        readOnly,
        onToggleSelection: togglePluginSelection,
      }))}

      {!readOnly && marketplaces.length > 0 && (
        <section className="min-w-0">
          <GroupHeading title={t('settings.plugins.marketplacesTitle')} hint={t('settings.plugins.marketplacesHint')} />
          <Card radius="lg" surface="lowest" padding="none" className="divide-y divide-[var(--color-border)] overflow-hidden">
            {marketplaces.map((marketplace) => (
              <div key={marketplace.name} className="flex min-w-0 items-start gap-3 px-4 py-3">
                <span className="mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-tertiary)]">
                  <Store size={14} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--color-text-primary)]">
                      {marketplace.name}
                    </span>
                    <Badge tone={marketplace.autoUpdate ? 'success' : 'neutral'}>
                      {marketplace.autoUpdate
                        ? t('settings.plugins.marketplaceAutoUpdateOn')
                        : t('settings.plugins.marketplaceAutoUpdateOff')}
                    </Badge>
                  </div>
                  <div className="mt-0.5 break-words font-mono text-[11px] leading-5 text-[var(--color-text-secondary)]">
                    {marketplace.source}
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-1.5 gap-y-1 text-xs text-[var(--color-text-tertiary)]">
                    <span>{t('settings.plugins.marketplaceInstalledCount', { count: String(marketplace.installedCount) })}</span>
                    {marketplace.lastUpdated && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{t('settings.plugins.marketplaceUpdatedAt', { value: new Date(marketplace.lastUpdated).toLocaleString() })}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </Card>
        </section>
      )}

      {!readOnly && (
        <ConfirmDialog
          open={batch !== null}
          onClose={() => setBatch(null)}
          onConfirm={handleBatchConfirm}
          title={t(batch?.action === 'enable' ? 'settings.plugins.bulkEnableTitle' : 'settings.plugins.bulkDisableTitle',
            { count: String(batch?.targets.length ?? 0) })}
          body={t(batch?.action === 'enable' ? 'settings.plugins.bulkEnableBody' : 'settings.plugins.bulkDisableBody',
            { names: batch?.names ?? '' })}
          confirmLabel={batch?.action === 'enable' ? t('settings.plugins.enable') : t('settings.plugins.disable')}
          cancelLabel={t('common.cancel')}
          confirmVariant={batch?.action === 'disable' ? 'danger' : 'primary'}
          loading={isApplying}
        />
      )}
    </div>
  )
}

type RenderGroupOptions = {
  onOpen: (id: string) => void
  t: ReturnType<typeof useTranslation>
  selectedKeys: Set<string>
  readOnly: boolean
  onToggleSelection: (key: string, selected: boolean) => void
}

/** 13 semibold secondary over the card it names, with an optional 12px hint. */
function GroupHeading({ title, hint, count }: { title: string; hint?: string; count?: number }) {
  return (
    <div className="mb-2 px-0.5">
      <div className="flex items-center gap-2">
        <h4 className="text-[13px] font-semibold text-[var(--color-text-secondary)]">{title}</h4>
        {count !== undefined && (
          <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">{count}</span>
        )}
      </div>
      {hint && <p className="mt-0.5 text-xs text-[var(--color-text-tertiary)]">{hint}</p>}
    </div>
  )
}

function renderGroup(
  bucket: PluginBucket,
  items: PluginSummary[],
  {
    onOpen,
    readOnly,
    t,
    selectedKeys,
    onToggleSelection,
  }: RenderGroupOptions,
) {
  if (items.length === 0) return null

  const titleKey =
    bucket === 'attention'
      ? 'settings.plugins.group.attention'
      : bucket === 'enabled'
        ? 'settings.plugins.group.enabled'
        : 'settings.plugins.group.disabled'

  return (
    <section key={bucket} className="min-w-0">
      <GroupHeading
        title={t(titleKey)}
        hint={t('settings.plugins.groupHint', { count: String(items.length) })}
        count={items.length}
      />
      <Card radius="lg" surface="lowest" padding="none" className="divide-y divide-[var(--color-border)] overflow-hidden">
        {items.map((plugin) => {
          const key = selectionKey(plugin)
          const selected = selectedKeys.has(key)
          return (
            <div
              key={key}
              className={cx(
                'group flex items-start gap-3 px-4 py-3 transition-colors duration-150',
                selected ? 'bg-[var(--color-surface-selected)]' : 'hover:bg-[var(--color-surface-hover)]',
              )}
            >
              {!readOnly && (canMutatePlugin(plugin) ? (
                <Checkbox
                  label={t('settings.plugins.selectPlugin', { name: plugin.name })}
                  labelHidden
                  checked={selected}
                  onChange={(event) => onToggleSelection(key, event.currentTarget.checked)}
                  containerClassName="mt-1 h-5 w-5 shrink-0"
                />
              ) : (
                <span className="mt-1 h-5 w-5 shrink-0" aria-hidden="true" />
              ))}
              <button
                type="button"
                onClick={() => onOpen(plugin.id)}
                className="flex min-w-0 flex-1 items-start gap-3 rounded-[var(--radius-sm)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)]"
              >
                <span
                  className={cx(
                    'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-[var(--radius-md)]',
                    plugin.hasErrors
                      ? 'bg-[var(--color-error-container)] text-[var(--color-on-error-container)]'
                      : 'bg-[var(--color-surface-container)] text-[var(--color-text-tertiary)]',
                  )}
                >
                  {plugin.hasErrors
                    ? <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                    : <Puzzle size={14} strokeWidth={1.75} aria-hidden="true" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all text-[13px] font-medium text-[var(--color-text-primary)]">
                      {plugin.name}
                    </span>
                    <PluginStatus plugin={plugin} />
                    <ScopePill scope={plugin.scope} />
                    {plugin.version && <Badge mono wrap className="max-w-full">v{plugin.version}</Badge>}
                  </div>
                  <p className="mt-0.5 break-words text-xs leading-5 text-[var(--color-text-secondary)]">
                    {plugin.description || t('settings.plugins.noDescription')}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-text-tertiary)]">
                    <span>{plugin.marketplace}</span>
                    {plugin.componentCounts.skills > 0 && (
                      <span>{t('settings.plugins.capability.skills', { count: String(plugin.componentCounts.skills) })}</span>
                    )}
                    {plugin.componentCounts.agents > 0 && (
                      <span>{t('settings.plugins.capability.agents', { count: String(plugin.componentCounts.agents) })}</span>
                    )}
                    {plugin.componentCounts.mcpServers > 0 && (
                      <span>{t('settings.plugins.capability.mcpServers', { count: String(plugin.componentCounts.mcpServers) })}</span>
                    )}
                    {!readOnly && plugin.errors.length > 0 && (
                      <span className="text-[var(--color-error)]">
                        {t('settings.plugins.errorCount', { count: String(plugin.errors.length) })}
                      </span>
                    )}
                  </div>
                </div>
                <ChevronRight
                  className="mt-1.5 flex-shrink-0 text-[var(--color-text-tertiary)] opacity-60 transition-opacity group-hover:opacity-100"
                  size={14}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </button>
            </div>
          )
        })}
      </Card>
    </section>
  )
}

function selectionKey(plugin: PluginSummary) {
  return JSON.stringify([plugin.id, plugin.scope, plugin.projectPath, plugin.installPath, plugin.version, plugin.enabled])
}

function formatPluginNames(plugins: PluginSummary[]) {
  return plugins.map((plugin) => plugin.name).join(', ')
}

/** Label above, figure below: the figure is what the eye lands on. */
function SummaryCard({
  label,
  value,
  icon: Icon,
}: {
  label: string
  value: string
  icon: LucideIcon
}) {
  return (
    <Card radius="lg" surface="lowest" padding="none" className="min-w-0 px-4 py-3">
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--color-text-tertiary)]">
        <Icon className="flex-shrink-0" size={14} strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 truncate">{label}</span>
      </div>
      <div className="mt-1 truncate text-[22px] font-semibold leading-7 tabular-nums text-[var(--color-text-primary)]">
        {value}
      </div>
    </Card>
  )
}

function ScopePill({ scope }: { scope: PluginSummary['scope'] }) {
  const t = useTranslation()
  return <Badge variant="outline">{t(`settings.plugins.scope.${scope}`)}</Badge>
}
