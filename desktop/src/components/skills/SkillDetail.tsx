import { useCallback, useEffect, useMemo, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useSkillStore } from '../../stores/skillStore'
import { useTranslation } from '../../i18n'
import { useUIStore } from '../../stores/uiStore'
import { ApiError } from '../../api/client'
import { marketApi } from '../../api/market'
import { mergeMarketRemoval, useMarketStore } from '../../stores/marketStore'
import { SkillDetailView, type SkillDetailMetaItem } from '../market/SkillDetailView'
import type { PreviewFileContent } from '../market/FilePreview'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { LoadingState } from '@/components/ui/LoadingState'

export function SkillDetail({ embedded = false }: { embedded?: boolean }) {
  const { selectedSkill, selectedSkillReturnTab, selectedSkillContext, isDetailLoading, clearSelection, fetchSkills } = useSkillStore()
  const t = useTranslation()
  const [target, setTarget] = useState<typeof selectedSkill>(null)
  const [removing, setRemoving] = useState<typeof selectedSkill>(null)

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
  const localMarketSkill = marketMeta && skillMeta.source === 'user' && skillMeta.rootFlavor !== 'agents' &&
    marketMeta.id === `${marketMeta.source}:${marketMeta.slug}` && marketMeta.slug.toLowerCase() === skillMeta.name &&
    (marketMeta.source === 'skillhub' || marketMeta.source === 'clawhub')
  // The host-local instance binds both the directory and its files, and expires on restart.
  const confirmation = localUninstall ?? marketUninstallToken
  const canUninstall = localMarketSkill && confirmation && (!localUninstall || localUninstall.dirName === skillMeta.name) &&
    /^[a-f0-9]{64}$/.test(typeof confirmation === 'string' ? confirmation : confirmation.instanceId)
  const hint = localMarketSkill && !canUninstall ? (
    <>
      <strong className="mr-2 font-medium text-[var(--color-text-primary)]">{t('market.uninstall.confirmTitle')}</strong>
      <span>{t('remoteHost.incompatible')}</span>
    </>
  ) : embedded && !marketMeta ? t('extensions.managedSkillHint') : null
  const entryFile = selectedSkill.files.find((f) => f.isEntry)
  const description = entryFile ? (entryFile.body ?? entryFile.content) : ''
  const descriptionFrontmatter = entryFile?.frontmatter

  const isCurrent = () => {
    const state = useSkillStore.getState()
    return !state.isDetailLoading && state.selectedSkill === selectedSkill && state.selectedSkillContext === selectedSkillContext
  }

  const runUninstall = async () => {
    if (!canUninstall || target !== selectedSkill || uninstalling || !isCurrent()) return
    setRemoving(selectedSkill)
    try {
      if (typeof confirmation === 'string') {
        await marketApi.uninstall(marketMeta.id, { local: true, uninstallToken: confirmation })
      } else {
        await marketApi.uninstallLocal(confirmation)
      }
      useMarketStore.setState(state => mergeMarketRemoval(state, marketMeta.id, owner))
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
        if (err.status === 409) message = t('remoteHost.skillChanged')
        if (err.status === 404 || err.status === 405) message = t('remoteHost.incompatible')
      }
      useUIStore.getState().addToast({ type: 'error', message })
    } finally {
      setRemoving(current => current === selectedSkill ? null : current)
    }
  }

  const actions = canUninstall ? (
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

  return (
    <>
      <SkillDetailView
        key={localUninstall?.instanceId ?? marketUninstallToken ?? selectedSkill.skillRoot}
        framed={!embedded}
        banner={hint ? (
          <p className="mt-4 text-xs leading-5 text-[var(--color-text-tertiary)]">
            {hint}
          </p>
        ) : undefined}
        name={name}
        version={skillMeta.version}
        sourceLabel={t(`settings.skills.source.${skillMeta.source}`)}
        summary={skillMeta.description}
        installState={marketMeta ? 'installed' : undefined}
        actions={actions}
        meta={meta}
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
