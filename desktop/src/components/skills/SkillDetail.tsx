import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useSkillStore } from '../../stores/skillStore'
import { useTranslation } from '../../i18n'
import { useUIStore } from '../../stores/uiStore'
import { ApiError } from '../../api/client'
import { connectionSignal, subscribeConnection } from '../../api/connectionLifetime'
import { marketApi } from '../../api/market'
import { mergeMarketRemoval, useMarketStore } from '../../stores/marketStore'
import { SkillDetailView, type SkillDetailMetaItem } from '../market/SkillDetailView'
import type { PreviewFileContent } from '../market/FilePreview'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { CopyButton } from '@/components/ui/CopyButton'
import { LoadingState } from '@/components/ui/LoadingState'
import { useExtensionWorkspace } from './useExtensionWorkspace'

export function SkillDetail({ embedded = false }: { embedded?: boolean }) {
  const {
    selectedSkill, selectedSkillReturnTab, selectedSkillContext,
    isDetailLoading, clearSelection, fetchSkills, fetchSkillDetail, error,
  } = useSkillStore()
  const { cwd, available, readOnly } = useExtensionWorkspace()
  const stale = !available || (readOnly && selectedSkillContext !== cwd)
  const t = useTranslation()
  const checkHintId = useId()
  const [unverified, setUnverified] = useState<typeof selectedSkill>(null)
  const [target, setTarget] = useState<typeof selectedSkill>(null)
  const [removing, setRemoving] = useState<typeof selectedSkill>(null)

  useEffect(() => {
    if (stale) clearSelection()
    if (readOnly) setTarget(null)
  }, [clearSelection, readOnly, stale])

  useEffect(() => subscribeConnection(() => {
    setTarget(null)
    setRemoving(null)
    setUnverified(null)
    clearSelection()
  }), [clearSelection])

  useEffect(() => useSkillStore.subscribe((state, previous) => {
    if (state.isDetailLoading || state.selectedSkill !== previous.selectedSkill ||
        state.selectedSkillContext !== previous.selectedSkillContext) setTarget(null)
  }), [])

  const handleBack = useCallback(() => {
    const returnTab = selectedSkillReturnTab
    clearSelection()
    if (!embedded && returnTab === 'plugins') {
      useUIStore.getState().setPendingSettingsTab('plugins')
    }
  }, [selectedSkillReturnTab, clearSelection, embedded])

  const files = selectedSkill?.files ?? []

  // The files tab shows the file as it is on disk — frontmatter included. The
  // preview splits the YAML block out and renders it as structured metadata.
  const loadFile = useCallback(
    (path: string): Promise<PreviewFileContent> => {
      const file = files.find((f) => f.path === path)
      if (!file) return Promise.reject(new Error(`File not found: ${path}`))
      return Promise.resolve({
        path: file.path,
        content: file.content,
        language: file.language,
        size: file.content.length,
        truncated: false,
      })
    },
    [files],
  )

  const meta = useMemo<SkillDetailMetaItem[]>(() => {
    if (!selectedSkill) return []
    const skillMeta = selectedSkill.meta
    const items: SkillDetailMetaItem[] = [
      { label: t('settings.skills.summary.source'), value: t(`settings.skills.source.${skillMeta.source}`) },
      { label: t('settings.skills.summary.totalFiles'), value: String(selectedSkill.files.length) },
      {
        label: t('settings.skills.summary.tokens'),
        value: t('settings.skills.tokenEstimateShort', {
          count: String(Math.ceil(skillMeta.contentLength / 4)),
        }),
      },
    ]
    if (selectedSkill.marketMeta?.source === 'clawhub') {
      const { owner } = selectedSkill.marketMeta
      items.push({ label: t('market.detail.author'), value: owner ? `@${owner}` : t('settings.skills.unavailable') })
    }
    if (selectedSkill.marketMeta?.installedAt) {
      items.push({
        label: t('market.install.state.installed'),
        value: new Date(selectedSkill.marketMeta.installedAt).toLocaleDateString(),
      })
    }
    // SKILL.md frontmatter used to be flattened into this sidebar, where long
    // values and list fields were unreadable. It now renders as a structured
    // panel in the overview tab instead.
    return items
  }, [selectedSkill, t])

  if (stale) return null
  if (isDetailLoading) {
    return <LoadingState label={t('common.loading')} labelHidden />
  }

  if (!selectedSkill) return null

  const skillMeta = selectedSkill.meta
  const { marketMeta, localUninstall, marketUninstallToken } = selectedSkill
  const owner = marketMeta?.source === 'clawhub' ? marketMeta.owner : undefined
  const name = skillMeta.displayName || skillMeta.name
  const removalName = owner ? `${name} · @${owner}` : name
  const uninstalling = removing === selectedSkill
  const userSkill = skillMeta.source === 'user' && skillMeta.rootFlavor !== 'agents'
  const localMarketSkill = marketMeta && userSkill &&
    marketMeta.id === `${marketMeta.source}:${marketMeta.slug}` && marketMeta.slug.toLowerCase() === skillMeta.name &&
    (marketMeta.source === 'skillhub' || marketMeta.source === 'clawhub')
  // An explicit null also covers a marker whose files failed local inspection.
  let version: string | null | undefined = userSkill && skillMeta.installedVersion === null ? null : skillMeta.version
  if (localMarketSkill && version !== null) {
    const identified = marketMeta.source === 'skillhub' || owner
    const release = skillMeta.installedVersion ?? marketMeta.version
    version = identified ? release?.trim() || null : null
  }
  // The host-local instance binds both the directory and its files, and expires on restart.
  const confirmation = localUninstall ?? marketUninstallToken
  const canUninstall = !readOnly && localMarketSkill && unverified !== selectedSkill && confirmation &&
    (!localUninstall || localUninstall.dirName === skillMeta.name) &&
    /^[a-f0-9]{64}$/.test(typeof confirmation === 'string' ? confirmation : confirmation.instanceId)
  const needsCheck = !readOnly && localMarketSkill && !canUninstall
  const hint = needsCheck ? (
    error ? t('market.detail.loadError') : unverified === selectedSkill ? t('remoteHost.skillChanged') :
    <>
      <strong className="mr-2 font-medium text-[var(--color-text-primary)]">{t('market.uninstall.confirmTitle')}</strong>
      <span>{t('remoteHost.incompatible')}</span>
    </>
  ) : embedded && !marketMeta ? t('extensions.managedSkillHint') : null
  const entryFile = selectedSkill.files.find((f) => f.isEntry)
  const description = entryFile ? (entryFile.body ?? entryFile.content) : ''
  const descriptionFrontmatter = entryFile?.frontmatter

  const connection = connectionSignal()
  const isCurrent = () => {
    const state = useSkillStore.getState()
    return !connection.aborted && !state.isDetailLoading && state.selectedSkill === selectedSkill && state.selectedSkillContext === selectedSkillContext
  }

  const runUninstall = async () => {
    if (!canUninstall || target !== selectedSkill || uninstalling || !isCurrent()) return
    const before = useMarketStore.getState()
    setRemoving(selectedSkill)
    try {
      const result = typeof confirmation === 'string'
        ? await marketApi.uninstall(marketMeta.id, { local: true, uninstallToken: confirmation })
        : await marketApi.uninstallLocal(confirmation)
      if (connection.aborted) return
      if (!result.ok) throw new Error(t('common.error'))
      useMarketStore.setState(state => mergeMarketRemoval(state, marketMeta.id, owner, null, {
        before,
        local: { dirName: skillMeta.name, owner, version: marketMeta.version, installedAt: marketMeta.installedAt },
      }))
      if (!isCurrent()) return
      useUIStore.getState().addToast({
        type: 'success',
        message: t('market.uninstall.success', { name: removalName }),
      })
      clearSelection()
      void fetchSkills(selectedSkillContext || undefined)
    } catch (err) {
      if (!isCurrent()) return
      setTarget(null)
      let message = err instanceof Error ? err.message : String(err)
      if (err instanceof ApiError) {
        if (err.status === 409) {
          message = t('remoteHost.skillChanged')
          const code = err.body && typeof err.body === 'object' && 'error' in err.body ? err.body.error : undefined
          if (code === 'CONFLICT' || code === 'MARKET_NOT_MANAGED') setUnverified(selectedSkill)
        }
        if (err.status === 404 || err.status === 405) message = t('remoteHost.incompatible')
      }
      useUIStore.getState().addToast({ type: 'error', message })
    } finally {
      if (!connection.aborted) setRemoving(current => current === selectedSkill ? null : current)
    }
  }

  const actions = needsCheck ? (
    <div className="flex min-w-0 flex-col gap-2 text-xs text-[var(--color-text-secondary)]">
      <code className="select-text break-all">{selectedSkill.skillRoot}</code>
      <CopyButton
        text={selectedSkill.skillRoot}
        label={t('openWith.copyPath')}
        copiedLabel={t('common.copied')}
        failedLabel={t('common.copyFailed')}
        className="min-h-6 self-start underline focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
      />
      <Button
        variant="secondary"
        aria-describedby={checkHintId}
        onClick={() => void fetchSkillDetail(skillMeta.source, skillMeta.name, selectedSkillContext || undefined, selectedSkillReturnTab)}
      >
        {t('settings.runtime.discovery.refresh')}
      </Button>
    </div>
  ) : canUninstall ? (
    <Button
      variant="danger-outline"
      size="base"
      data-testid="local-skill-uninstall-button"
      loading={uninstalling}
      icon={<Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />}
      onClick={() => setTarget(selectedSkill)}
    >
      {uninstalling ? t('market.uninstall.uninstalling') : t('market.uninstall.action')}
    </Button>
  ) : undefined

  const detail = (
    <SkillDetailView
      key={localUninstall?.instanceId ?? marketUninstallToken ?? selectedSkill.skillRoot}
      framed={!embedded}
      banner={hint && !readOnly ? (
        <p
          id={needsCheck ? checkHintId : undefined}
          role={needsCheck && (error || unverified === selectedSkill) ? 'alert' : undefined}
          className="mt-4 text-xs leading-5 text-[var(--color-text-tertiary)]"
        >
          {hint}
        </p>
      ) : undefined}
      name={name}
      version={version ?? undefined}
      sourceLabel={t(`settings.skills.source.${skillMeta.source}`)}
      summary={skillMeta.description}
      installState={marketMeta ? 'installed' : undefined}
      actions={actions}
      meta={version === null
        ? [...meta, { label: t('market.detail.installedVersion'), value: t('market.detail.unknownVersion') }]
        : meta}
      description={description}
      descriptionFrontmatter={descriptionFrontmatter}
      files={selectedSkill.files.map((f) => ({
        path: f.path,
        size: f.content.length,
        language: f.language,
      }))}
      loadFile={loadFile}
      onBack={handleBack}
      backLabel={t('settings.skills.back')}
    />
  )
  if (readOnly) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col [overflow-wrap:anywhere] [&_button]:min-h-11">
        {detail}
      </div>
    )
  }
  return (
    <>
      {detail}
      <ConfirmDialog
        open={!!canUninstall && target === selectedSkill}
        onClose={() => setTarget(null)}
        onConfirm={() => void runUninstall()}
        title={t('market.uninstall.confirmTitle')}
        body={(
          <div className="space-y-2 text-sm leading-6 text-[var(--color-text-secondary)]">
            {marketMeta?.source === 'clawhub' && !owner && <p>{t('market.uninstall.ownerUnknown')}</p>}
            <p className="break-words">{t('market.uninstall.confirmMessage', {
              name: removalName,
              path: selectedSkill.skillRoot,
            })}</p>
          </div>
        )}
        confirmLabel={t('market.uninstall.action')}
        cancelLabel={t('market.installConfirm.cancel')}
        confirmVariant="danger"
        loading={uninstalling}
      />
    </>
  )
}
