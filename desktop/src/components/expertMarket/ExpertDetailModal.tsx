import { useEffect, useState } from 'react'
import { useTranslation } from '@/i18n'
import { useSettingsStore } from '@/stores/settingsStore'
import { useExpertMarketStore } from '@/stores/expertMarketStore'
import { expertMarketApi, type ExpertCatalogItem, type ExpertDetailResponse } from '@/api/expertMarket'
import { connectionSignal } from '@/api/connectionLifetime'
import { isMainStationAuthRequired } from '@/components/mainStationExt/MainStationAuthRequired'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { LoadingState } from '@/components/ui/LoadingState'
import { ErrorState } from '@/components/ui/ErrorState'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ExpertAvatar } from './ExpertAvatar'

type Props = {
  slug: string | null
  onClose: () => void
  onUse: (expert: ExpertCatalogItem, prompt: string) => void
  onAuthRequired: () => void
}

export function ExpertDetailModal({ slug, onClose, onUse, onAuthRequired }: Props) {
  const t = useTranslation()
  const locale = useSettingsStore(state => state.locale)
  const isZh = locale === 'zh' || locale === 'zh-TW'
  const items = useExpertMarketStore(state => state.items)
  const installing = useExpertMarketStore(state => state.installing)
  const installExpert = useExpertMarketStore(state => state.installExpert)
  const uninstallExpert = useExpertMarketStore(state => state.uninstallExpert)

  const [detail, setDetail] = useState<ExpertDetailResponse['detail'] | null>()
  const [error, setError] = useState<{ message: string; agentNames?: string[] } | null>(null)
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [selectedPrompt, setSelectedPrompt] = useState<string>('')

  useEffect(() => {
    setError(null)
    setSelectedPrompt('')
    setDetail(undefined)
    if (!slug) return
    const owner = connectionSignal()
    let active = true
    // This visit needs the actual authorization error, even when a previous
    // visit successfully fetched details for the same slug.
    void expertMarketApi.getDetail(slug).then(result => {
      if (active && !owner.aborted) setDetail(result.detail)
    }, err => {
      if (!active || owner.aborted) return
      if (isMainStationAuthRequired(err)) return onAuthRequired()
      setDetail(null)
    })
    return () => { active = false }
  }, [slug, onAuthRequired])

  const item = slug ? items.find(entry => entry.slug === slug) : undefined
  if (!slug || !item) return null

  const busy = installing.has(slug)
  const prompts = detail?.prompts.length
    ? detail.prompts
    : (isZh ? item.openingPrompts : item.openingPromptsEn).length
      ? (isZh ? item.openingPrompts : item.openingPromptsEn)
      : []
  const name = isZh ? item.name : item.nameEn || item.name
  const description = isZh ? item.description : item.descriptionEn || item.description
  const tags = isZh ? item.tags : item.tagsEn

  const runAction = async (action: () => Promise<void>) => {
    setError(null)
    try {
      await action()
    } catch (err) {
      if (isMainStationAuthRequired(err)) return onAuthRequired()
      const candidate = err as { message?: string; body?: { agentNames?: string[] } }
      setError({
        message: candidate?.message || String(err),
        agentNames: candidate?.body?.agentNames,
      })
    }
  }

  return (
    <Modal
      open={Boolean(slug)}
      onClose={onClose}
      width={680}
      title={name}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {item.installed && (
              <Button variant="danger-ghost" size="base" onClick={() => setConfirmUninstall(true)} disabled={busy}>
                {t('expertMarket.uninstall')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {item.installed ? (
              <>
                <Button variant="secondary" size="base" onClick={() => void runAction(() => installExpert(slug, true))} loading={busy}>
                  {t('expertMarket.reinstallOrUpdate')}
                </Button>
                <Button variant="primary" size="base" onClick={() => onUse(item, selectedPrompt || prompts[0] || '')} disabled={busy}>
                  {t('expertMarket.useExpert')}
                </Button>
              </>
            ) : (
              <Button variant="primary" size="base" onClick={() => void runAction(() => installExpert(slug, false))} loading={busy}>
                {busy ? t('expertMarket.installing') : t('expertMarket.install')}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        <div className="flex items-start gap-3">
          <ExpertAvatar iconUrl={item.iconUrl} name={name} slug={item.slug} size={48} />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {item.kind === 'team' && <Badge tone="brand">{t('expertMarket.teamBadge')}</Badge>}
              {item.installed && <Badge tone="success">{t('expertMarket.installedBadge')}</Badge>}
              <span className="text-xs text-[var(--color-text-tertiary)]">v{item.version}</span>
            </div>
            <p className="text-sm text-[var(--color-text-secondary)]">{description}</p>
            <div className="flex flex-wrap gap-1.5">
              {tags.map(tag => <Badge key={tag} variant="outline" size="sm">{tag}</Badge>)}
            </div>
          </div>
        </div>

        {item.kind === 'team' && (
          <p className="text-xs text-[var(--color-text-secondary)]">{t('expertMarket.teamInstallHint')}</p>
        )}
        {detail?.bundledSkills && detail.bundledSkills.length > 0 && (
          <div>
            <h4 className="mb-1.5 text-xs font-semibold text-[var(--color-text-primary)]">{t('expertMarket.bundledSkills')}</h4>
            <div className="flex flex-wrap gap-1.5">
              {detail.bundledSkills.map(skill => <Badge key={skill} size="sm">{skill}</Badge>)}
            </div>
          </div>
        )}

        {prompts.length > 0 && (
          <div>
            <h4 className="mb-2 text-xs font-semibold text-[var(--color-text-primary)]">{t('expertMarket.openingPrompts')}</h4>
            <div className="space-y-1.5">
              {prompts.map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  aria-pressed={selectedPrompt === prompt}
                  onClick={() => setSelectedPrompt(prompt)}
                  className={`w-full rounded-[var(--radius-md)] border px-3 py-2 text-left text-xs text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
                    selectedPrompt === prompt
                      ? 'border-[var(--color-brand)] bg-[var(--color-brand-soft)]'
                      : 'border-[var(--color-border)] bg-[var(--color-surface)]'
                  }`}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {detail === undefined && <LoadingState variant="inline" size="sm" label={t('expertMarket.loadingDetail')} />}

        {error && (
          <div className="space-y-2">
            <ErrorState
              title={t('expertMarket.actionFailed')}
              detail={error.message}
            />
            {error.agentNames && error.agentNames.length > 0 && (
              <div className="text-xs text-[var(--color-text-secondary)]">
                <span>{t('expertMarket.conflictAgents')}</span>
                {error.agentNames.join(', ')}
              </div>
            )}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirmUninstall}
        loading={busy}
        onClose={() => setConfirmUninstall(false)}
        onConfirm={async () => {
          await runAction(() => uninstallExpert(slug))
          setConfirmUninstall(false)
        }}
        title={t('expertMarket.uninstallConfirmTitle')}
        body={t('expertMarket.uninstallConfirmBody')}
        confirmLabel={t('expertMarket.uninstall')}
        cancelLabel={t('expertMarket.cancel')}
      />
    </Modal>
  )
}
