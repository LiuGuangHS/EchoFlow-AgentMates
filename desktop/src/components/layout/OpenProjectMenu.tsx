import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Menu } from '@base-ui/react/menu'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { IconButton } from '@/components/ui/IconButton'
import { Spinner } from '@/components/ui/Spinner'
import { useUIStore } from '../../stores/uiStore'
import { useTranslation } from '../../i18n'
import { useOpenTargetStore } from '../../stores/openTargetStore'
import { TargetIcon } from '@/components/composite/TargetIcon'

type Props = {
  path: string | null | undefined
}

export function OpenProjectMenu({ path }: Props) {
  const t = useTranslation()
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal)
  const targets = useOpenTargetStore((state) => state.targets)
  const primaryTargetId = useOpenTargetStore((state) => state.primaryTargetId)
  const ensureTargets = useOpenTargetStore((state) => state.ensureTargets)
  const refreshTargets = useOpenTargetStore((state) => state.refreshTargets)
  const loadFailed = useOpenTargetStore((state) => !!state.error && !state.targets.length)
  const openTarget = useOpenTargetStore((state) => state.openTarget)
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const firstItemRef = useRef<HTMLElement>(null)
  const focusedItem = useRef<{ node: HTMLElement; id: string; index: number } | null>(null)
  const retryFocused = useRef<AbortSignal | null>(null)
  const [retryOwner, setRetryOwner] = useState<AbortSignal | null>(null)
  const retrying = retryOwner === owner
  const hasMenu = targets.length > 1
  const primaryTarget = targets.find((target) => target.id === primaryTargetId) ?? targets[0]

  useEffect(() => {
    if (path) void ensureTargets()
  }, [ensureTargets, owner, path])

  useLayoutEffect(() => {
    setOpen(false)
  }, [path, hasMenu, owner])

  useLayoutEffect(() => {
    const item = focusedItem.current
    if (!open) {
      focusedItem.current = null
    } else if (item && !item.node.isConnected) {
      // An app disappearing must not leave Enter aimed at its replacement.
      setOpen(false)
      if (document.activeElement === document.body) buttonRef.current?.focus({ preventScroll: true })
    } else if (item && item.node === document.activeElement && targets[item.index]?.id !== item.id) {
      // Discovery moved the focused app. Re-enter through the popup so Base UI
      // navigates from its new position instead of the previous numeric index.
      item.node.parentElement?.focus({ preventScroll: true })
    }
  }, [open, targets])

  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [open])

  // A successful discovery can replace the retry button with a new menu trigger.
  useLayoutEffect(() => {
    if (retryFocused.current === owner && primaryTarget) buttonRef.current?.focus({ preventScroll: true })
    if (primaryTarget || !path) retryFocused.current = null
  }, [primaryTarget, path, owner])

  const retry = async () => {
    if (retrying || owner.aborted) return
    setRetryOwner(owner)
    try {
      await refreshTargets()
    } finally {
      if (!owner.aborted) setRetryOwner(null)
    }
  }

  const handleOpenTarget = async (targetId: string) => {
    if (!path || owner.aborted) return
    try {
      await openTarget(targetId, path)
    } catch {
      if (owner.aborted) return
      useUIStore.getState().addToast({ type: 'error', message: t('openProject.openFailed') })
    }
  }

  if (!path) return null
  if (loadFailed || (retrying && !primaryTarget)) {
    return (
      <IconButton
        label={t('openProject.retryTargets')}
        icon={retrying ? <Spinner size={14} /> : <RefreshCw size={14} />}
        size="sm"
        aria-busy={retrying || undefined}
        aria-disabled={retrying || undefined}
        onFocus={() => { retryFocused.current = owner }}
        onBlur={() => { retryFocused.current = null }}
        onClick={() => void retry()}
      />
    )
  }
  if (!primaryTarget) return null

  if (!hasMenu) {
    return (
      <IconButton
        ref={buttonRef}
        label={t('openProject.openIn', { target: primaryTarget.label })}
        size="sm"
        tone="muted"
        bordered
        icon={<TargetIcon target={primaryTarget} />}
        onClick={() => void handleOpenTarget(primaryTarget.id)}
      />
    )
  }

  const buttonLabel = t('openProject.openProject')
  return (
    <Menu.Root
      modal={false}
      open={open}
      onOpenChange={setOpen}
      onItemHighlighted={(item, { reason }) => {
        // Wrapping normally defers focus by a frame. Enter must follow the
        // highlighted command even when both key presses arrive in that frame.
        if (reason === 'keyboard' && focusedItem.current?.node === document.activeElement) item?.focus()
      }}
    >
      <Menu.Trigger
        ref={buttonRef}
        type="button"
        aria-label={buttonLabel}
        title={buttonLabel}
        className="inline-flex h-7 min-w-[2.75rem] items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-1.5 text-[var(--color-text-tertiary)] transition-[background-color,color,border-color,box-shadow] duration-150 ease-out hover:border-[var(--color-outline)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)]"
      >
        <TargetIcon target={primaryTarget} />
        <ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          positionMethod="fixed"
          align="end"
          sideOffset={6}
          collisionPadding={12}
          collisionAvoidance={{ side: 'none', align: 'shift' }}
          className="z-[var(--z-dropdown)]"
        >
          <Menu.Popup
            aria-label={buttonLabel}
            onFocus={(event) => {
              // Pointer opens focus the popup itself. Start on the first command.
              if (event.target === event.currentTarget) {
                const item = focusedItem.current?.node
                const target = item === event.relatedTarget ? item : firstItemRef.current
                target?.focus({ preventScroll: true })
              }
            }}
            className="max-h-[var(--available-height)] min-w-[min(220px,calc(100vw-24px))] max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]"
          >
            {targets.map((target, index) => (
              <Menu.Item
                key={target.id}
                ref={index === 0 ? firstItemRef : undefined}
                label={target.label}
                onFocus={event => { focusedItem.current = { node: event.currentTarget, id: target.id, index } }}
                onClick={() => void handleOpenTarget(target.id)}
                className="flex h-9 w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2 text-left text-[13px] text-[var(--color-text-primary)] focus:outline-hidden data-[highlighted]:bg-[var(--color-surface-hover)] focus-visible:bg-[var(--color-surface-hover)] forced-colors:data-[highlighted]:underline"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center text-[var(--color-text-secondary)]">
                  <TargetIcon target={target} size={20} />
                </span>
                <span className="min-w-0 truncate">{target.label}</span>
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
