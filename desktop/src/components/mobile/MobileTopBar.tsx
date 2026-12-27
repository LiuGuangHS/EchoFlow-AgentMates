import { createContext, useContext, useEffect, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, History, LayoutGrid, Settings, Smartphone } from 'lucide-react'
import type { PhoneWorkspace } from '@/lib/phoneWorkspace'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { MobileAttentionDot } from '../layout/MobileAttentionDot'

// A detail inside the current page shares the shell's single history guard.
export type MobileBackStep = { close: () => void }
export const MobileBackContext = createContext<((step: MobileBackStep | null) => void) | null>(null)

export function useMobileBackStep(open: boolean, close: () => void) {
  const setStep = useContext(MobileBackContext)
  useEffect(() => {
    if (!open || !setStep) return
    setStep({ close })
    return () => setStep(null)
  }, [open, close, setStep])
}

type Props = {
  title: string
  subtitle?: ReactNode
  onSwitchDevice?: () => void
  /** Absent on a page with nothing above it (the tablet's session pane). */
  onBack?: () => void
  backLabel?: string
  /** The session on screen, so the dot on Back only counts the others. */
  activeSessionId?: string | null
  trailing?: ReactNode
}

export function MobileTopBar({
  title, subtitle, onSwitchDevice, onBack, backLabel, activeSessionId = null, trailing,
}: Props) {
  const t = useTranslation()
  return (
    <div
      data-testid="mobile-top-bar"
      className="flex min-h-14 shrink-0 items-center gap-1 border-b border-[var(--color-border)] bg-[var(--color-surface)] py-1 pl-1 pr-2"
    >
      {onBack ? (
        <span className="relative inline-flex shrink-0">
          <IconButton
            data-testid="mobile-back"
            size="2xl"
            tone="secondary"
            icon={<ChevronLeft size={22} strokeWidth={1.75} aria-hidden="true" />}
            label={backLabel ?? t('mobile.nav.back')}
            onClick={onBack}
          />
          <MobileAttentionDot activeSessionId={activeSessionId} />
        </span>
      ) : !onSwitchDevice && <span className="w-3 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        {onSwitchDevice ? (
          <Button
            size="base"
            variant="ghost"
            className="min-h-11 max-w-full"
            aria-label={t('mobile.workspace.switchDevice', { device: title })}
            onClick={onSwitchDevice}
          >
            <span className="truncate text-[15px] font-semibold text-[var(--color-text-primary)]">{title}</span>
            <ChevronDown className="shrink-0" size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        ) : (
          <h1 className="truncate text-[15px] font-semibold leading-tight text-[var(--color-text-primary)]">{title}</h1>
        )}
        {subtitle ? (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-[12px] text-[var(--color-text-tertiary)]">
            {subtitle}
          </div>
        ) : null}
      </div>
      {trailing ? <div className="flex shrink-0 items-center gap-1">{trailing}</div> : null}
    </div>
  )
}

export function MobileWorkspaceBar({ workspace, onBack, onHistory, onSettings }: {
  workspace: PhoneWorkspace
  onBack?: () => void
  onHistory: () => void
  onSettings: () => void
}) {
  const t = useTranslation()
  return (
    <MobileTopBar
      title={workspace.name}
      onSwitchDevice={() => workspace.navigate('hosts')}
      onBack={onBack}
      trailing={
        <>
          {!workspace.projectRoot && (
            <IconButton
              size="2xl"
              tone="secondary"
              label={t('mobile.workspace.returnToPhone')}
              icon={<Smartphone size={20} strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => workspace.navigate('phone')}
            />
          )}
          <IconButton
            size="2xl"
            tone="secondary"
            label={t('mobile.workspace.phoneTools')}
            icon={<LayoutGrid size={20} strokeWidth={1.75} aria-hidden="true" />}
            onClick={() => workspace.navigate('dashboard')}
          />
          {!onBack && (
            <>
              <span className="relative inline-flex">
                <IconButton
                  size="2xl"
                  tone="secondary"
                  label={t('mobile.home.title')}
                  icon={<History size={20} strokeWidth={1.75} aria-hidden="true" />}
                  onClick={onHistory}
                />
                <MobileAttentionDot activeSessionId={null} />
              </span>
              <IconButton
                size="2xl"
                tone="secondary"
                label={t('sidebar.settings')}
                icon={<Settings size={20} strokeWidth={1.75} aria-hidden="true" />}
                onClick={onSettings}
              />
            </>
          )}
        </>
      }
    />
  )
}
