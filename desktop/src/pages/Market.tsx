import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { useTranslation } from '../i18n'
import {
  canUninstallMarketSkill, differentInstallation, marketKeyOf, marketOwnerOf, marketSkillKey, readMarketDetail,
  sameMarketRelease, useMarketStore,
} from '../stores/marketStore'
import { useSkillStore } from '../stores/skillStore'
import { useUIStore } from '../stores/uiStore'
import { InstallConfirmDialog } from '../components/market/InstallConfirmDialog'
import { MarketHome, type MarketListPosition } from '../components/market/MarketHome'
import { MarketSkillDetail } from '../components/market/MarketSkillDetail'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import type { NormalizedSkill } from '../types/market'

function confirmationName(skill: NormalizedSkill) {
  const owner = marketOwnerOf(skill)
  return owner ? `${skill.name} (@${owner})` : skill.name
}

type UninstallTarget = { skill: NormalizedSkill; requestId: number }

function confirmedRemoval(state: ReturnType<typeof useMarketStore.getState>, target: UninstallTarget | null) {
  const { detail, selectedId, selectedOwner, detailRequestId } = state
  if (!target || target.requestId !== detailRequestId || !detail || !canUninstallMarketSkill(detail)) return null
  const { skill } = target
  if (selectedId !== skill.id || (selectedOwner ?? undefined) !== marketOwnerOf(skill)) return null
  // A same-release update may replace the proof. Only the proof shown in this dialog was confirmed.
  if (!sameMarketRelease(skill, detail) || !skill.installedInfo || !detail.installedInfo ||
      differentInstallation(skill.installedInfo, detail.installedInfo)) return null
  return skill
}

export function Market({ featured }: { featured?: ReactNode } = {}) {
  const t = useTranslation()
  const selectedKey = useMarketStore(s => s.selectedId && marketSkillKey(s.selectedId, s.selectedOwner))
  const listPosition = useRef<MarketListPosition | null>(null)
  const installingIds = useMarketStore((s) => s.installingIds)
  const [target, setTarget] = useState<NormalizedSkill | null>(null)
  const confirmInstall = useMarketStore((s) =>
    target && (s.selectedId ? s.detail === target : s.items.includes(target)) ? target : null)
  const confirmOwner = marketOwnerOf(confirmInstall)
  const confirmCard = useMarketStore((s) => confirmInstall && s.items.find(item => sameMarketRelease(item, confirmInstall)))
  const confirmDetail = useMarketStore((s) => {
    if (!confirmInstall) return null
    const detail = s.detail ?? s.detailCache.get(marketKeyOf(confirmInstall))
    return detail && sameMarketRelease(confirmInstall, detail) ? detail : null
  })
  // Keep the review and its checkbox tied to stable objects, even for unversioned details.
  const installDialog = useMemo(() => {
    const skill = confirmCard ?? confirmInstall
    if (confirmDetail && skill === confirmDetail) {
      const detail = { ...confirmDetail, name: confirmationName(confirmDetail) }
      return { skill: detail, detail }
    }
    return { skill: skill && { ...skill, name: confirmationName(skill) }, detail: confirmDetail }
  }, [confirmCard, confirmInstall, confirmDetail])
  const [uninstallTarget, setUninstallTarget] = useState<UninstallTarget | null>(null)
  const confirmUninstall = useMarketStore(s => confirmedRemoval(s, uninstallTarget))
  const uninstallOwner = marketOwnerOf(confirmUninstall)
  const dialogConnection = connectionSignal()

  useEffect(() => subscribeConnection(() => {
    setTarget(null)
    setUninstallTarget(null)
  }), [])

  useEffect(() => {
    if (!confirmUninstall) setUninstallTarget(null)
  }, [confirmUninstall])

  useEffect(() => {
    if (!confirmInstall) {
      setTarget(null)
      return
    }
    if (confirmDetail) {
      if (confirmDetail.installState !== 'installable') {
        setTarget(null)
        // Display the conflict just reviewed instead of issuing another lookup for it.
        void useMarketStore.getState().openDetail(confirmInstall.id, confirmOwner, false)
      }
      return
    }
    let cancelled = false
    const connection = connectionSignal()
    const { id } = confirmInstall
    void readMarketDetail(id, confirmOwner).then(detail => {
      if (cancelled || connection.aborted) return
      const state = useMarketStore.getState()
      if (!detail || !sameMarketRelease(confirmInstall, detail)) {
        setTarget(null)
        void state.openDetail(id, confirmOwner, true)
        return
      }
      const detailCache = new Map(state.detailCache)
      detailCache.set(marketKeyOf(confirmInstall), detail)
      useMarketStore.setState({ detailCache })
    }, () => {
      if (cancelled || connection.aborted) return
      setTarget(null)
      useUIStore.getState().addToast({ type: 'error', message: t('market.detail.loadError') })
    })
    return () => { cancelled = true }
  }, [confirmInstall, confirmDetail, confirmOwner, t])

  /** An unpinned card must not pick up a named publisher's metadata. */
  const findSkill = (id: string, owner?: string): NormalizedSkill | null => {
    const state = useMarketStore.getState()
    const matches = (skill: NormalizedSkill) => skill.id === id && marketOwnerOf(skill) === owner
    if (state.detail && matches(state.detail)) return state.detail
    return state.items.find(matches) ?? state.detailCache.get(marketSkillKey(id, owner)) ?? null
  }

  const requestInstall = (id: string, owner?: string) => {
    // A bare ClawHub id can match several cards. Resolve it on the detail page
    // so the reader sees the actual publisher before deciding to install.
    if (id.startsWith('clawhub:') && !owner) {
      void useMarketStore.getState().openDetail(id)
      return
    }
    const skill = findSkill(id, owner)
    if (skill?.installState !== 'installable' || marketOwnerOf(skill) !== owner) return
    if (!useMarketStore.getState().detail && (!skill.version || !skill.author.handle)) {
      void useMarketStore.getState().openDetail(id, owner)
      return
    }
    setTarget(skill)
  }

  const requestUninstall = (id: string, owner?: string) => {
    const { detail, detailRequestId } = useMarketStore.getState()
    if (detail?.id === id && marketOwnerOf(detail) === owner && canUninstallMarketSkill(detail)) {
      setUninstallTarget({ skill: detail, requestId: detailRequestId })
    }
  }

  const runInstall = async (acknowledged: boolean) => {
    const skill = confirmInstall
    if (dialogConnection.aborted || !skill || confirmDetail?.installState !== 'installable') return
    const review = { reviewId: confirmDetail.reviewId, acknowledged }
    const origin = useMarketStore.getState()
    if (origin.selectedId ? origin.detail !== skill : !origin.items.includes(skill)) return
    const ok = await origin.install(skill.id, confirmOwner, review)
    if (dialogConnection.aborted) return
    setTarget(current => current === skill ? null : current)
    const state = useMarketStore.getState()
    if (origin.detailRequestId !== state.detailRequestId) return
    if (ok) {
      useUIStore.getState().addToast({
        type: 'success',
        message: t('market.installSuccess', { name: skill.name }),
      })
      // Keep the Settings → Skills browser in sync.
      void useSkillStore.getState().fetchSkills()
    } else {
      const error = state.installError
      if (error?.id === skill.id && error.owner === confirmOwner) {
        if (error.kind === 'reviewRequired') void useMarketStore.getState().openDetail(skill.id, confirmOwner, true)
        useUIStore.getState().addToast({
          type: 'error',
          message:
            error.kind === 'generic'
              ? t('market.installError.generic', { message: error.message })
              : t(`market.installError.${error.kind}`),
        })
      }
    }
  }

  const runUninstall = async () => {
    const skill = confirmUninstall
    const origin = useMarketStore.getState()
    const uninstallToken = skill?.installedInfo?.uninstallToken
    if (dialogConnection.aborted || !skill || !uninstallToken || confirmedRemoval(origin, uninstallTarget) !== skill) return
    const ok = await origin.uninstall(skill.id, { owner: uninstallOwner, uninstallToken })
    if (dialogConnection.aborted) return
    setUninstallTarget(current => current === uninstallTarget ? null : current)
    const state = useMarketStore.getState()
    if (origin.detailRequestId !== state.detailRequestId) return
    if (ok) {
      useUIStore.getState().addToast({
        type: 'success',
        message: t('market.uninstall.success', { name: confirmationName(skill) }),
      })
      void useSkillStore.getState().fetchSkills()
    } else {
      const error = state.installError
      if (error?.id === skill.id && error.owner === uninstallOwner) {
        useUIStore.getState().addToast({ type: 'error', message: error.message })
      }
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--color-surface)]">
      {selectedKey ? (
        <MarketSkillDetail key={selectedKey} onRequestInstall={requestInstall} onRequestUninstall={requestUninstall} />
      ) : (
        <MarketHome positionRef={listPosition} onRequestInstall={requestInstall} featured={featured} />
      )}

      <InstallConfirmDialog
        skill={installDialog.skill}
        detail={installDialog.detail}
        open={confirmInstall !== null}
        reviewing={!confirmDetail}
        installing={confirmInstall !== null && installingIds.has(confirmInstall.id)}
        onConfirm={(acknowledged) => void runInstall(acknowledged)}
        onClose={() => setTarget(null)}
      />

      <ConfirmDialog
        open={confirmUninstall !== null}
        onClose={() => setUninstallTarget(null)}
        onConfirm={() => void runUninstall()}
        title={t('market.uninstall.confirmTitle')}
        body={
          confirmUninstall
            ? t('market.uninstall.confirmMessage', {
                name: confirmationName(confirmUninstall),
                path: `…/skills/${confirmUninstall.installedInfo?.dirName}/`,
              })
            : ''
        }
        confirmLabel={t('market.uninstall.action')}
        cancelLabel={t('market.installConfirm.cancel')}
        confirmVariant="danger"
        loading={confirmUninstall !== null && installingIds.has(confirmUninstall.id)}
      />
    </div>
  )
}
