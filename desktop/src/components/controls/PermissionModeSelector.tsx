import { useSideChatStore } from '@/stores/sideChatStore'
import { forwardRef, useState, useRef, useLayoutEffect, useCallback, useId, useImperativeHandle, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import DOMPurify from 'dompurify'
import { Check, ChevronDown, CirclePlay, DraftingCompass, Folder, Gavel, ShieldCheck, Zap, type LucideIcon } from 'lucide-react'
import { useMenuKeyboard } from '@/components/workbench/menuKeyboard'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { isImeComposing } from '@/lib/ime'
import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'
import { useTranslation } from '../../i18n'
import type { PermissionMode } from '../../types/settings'
import { useMobileViewport } from '../../hooks/useMobileViewport'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import { Badge, StatusDot, type Tone } from '@/components/ui/Badge'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { AutoModeOptInDialog } from './AutoModeOptInDialog'
import { usePickerPopover } from './usePickerPopover'
import { PERMISSION_MODE_LABEL_KEYS, useResolvedPermissionMode } from './permissionModeState'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import {
  COMPOSER_MENU_ITEM,
  COMPOSER_MENU_ITEM_ACTIVE,
  COMPOSER_MENU_SECTION,
  COMPOSER_POPOVER,
} from '@/components/chat/composerMenuStyles'

/**
 * The trigger states the mode as a risk-coloured dot rather than repeating the
 * menu's glyph: on the composer toolbar the reader needs "how much can it do
 * without me" at a glance, and a colour answers that faster than a symbol. The
 * per-mode glyphs stay in the menu, where there is room to tell them apart.
 */
// Green when every write still asks first, amber once some run unattended,
// red when nothing asks at all. Brand is not a risk level: terracotta is kept
// for the brand, the send key and selection.
const MODE_DOT_TONE: Record<PermissionMode, Tone> = {
  plan: 'success',
  default: 'success',
  acceptEdits: 'warning',
  auto: 'warning',
  bypassPermissions: 'danger',
  dontAsk: 'danger',
}

const MODE_ICONS: Record<PermissionMode, LucideIcon> = {
  default: ShieldCheck,
  acceptEdits: Zap,
  auto: CirclePlay,
  plan: DraftingCompass,
  bypassPermissions: Gavel,
  dontAsk: Gavel,
}

function ItemIcon({ mode }: { mode: PermissionMode }) {
  const Icon = MODE_ICONS[mode]
  return <Icon aria-hidden="true" size={16} strokeWidth={1.75} />
}

export type PermissionModeSelectorHandle = {
  /** Opens the mode menu, as a tap on the trigger would. */
  open: () => void
}

type Props = {
  lean?: boolean
  sessionId?: string
  workDir?: string
  compact?: boolean
  disabled?: boolean
  /**
   * `chip` always shows the trigger. `elevatedOnly` hides it while every write
   * still asks first: the phone composer keeps the mode in its + sheet, and
   * only puts the trigger on the toolbar once some writes run unattended — the
   * one state worth a glance. `quiet` shows only the mode glyph in the default
   * mode (every write asks first) and the full chip (risk dot, label) in any
   * other, plan mode included: the default stays out of the way, and a
   * departure from it is named.
   */
  trigger?: 'chip' | 'elevatedOnly' | 'quiet'
  menuPlacement?: 'top' | 'bottom'
  /**
   * Which trigger edge the desktop menu lines up with. `right` keeps it inside
   * the container when the trigger sits at the end of a row, as in Settings.
   */
  menuAlign?: 'left' | 'right'
  /** Controlled mode: override current value */
  value?: PermissionMode
  /** Controlled mode: called on change instead of updating global store */
  onChange?: (mode: PermissionMode) => void
}

export const PermissionModeSelector = forwardRef<PermissionModeSelectorHandle, Props>(function PermissionModeSelector(
  {
    lean = false, sessionId, workDir: workDirProp, compact = false, disabled = false,
    trigger = 'chip', menuPlacement = 'top', menuAlign = 'left', value, onChange,
  }: Props = {},
  handleRef,
) {
  const t = useTranslation()
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal)
  const workspace = getPhoneWorkspace()
  const mobileViewport = useMobileViewport()
  const isMobile = !!workspace || (mobileViewport && !isDesktopRuntime())
  const {
    autoModeOptInAccepted,
    acceptAutoModeOptIn,
  } = useSettingsStore()
  const setSessionPermissionMode = useChatStore((s) => s.setSessionPermissionMode)
  const selectedTabId = useTabStore((s) => s.activeTabId)
  const activeTabId = sessionId ?? selectedTabId
  const isControlled = value !== undefined
  const engine = useChatStore(s => !isControlled && activeTabId ? s.sessions[activeTabId]?.antigravity : undefined)
  const runtimeModes = useChatStore(s => activeTabId ? s.sessions[activeTabId]?.runtimeSnapshot?.configuration?.permissionModes : undefined)
  const sideChat = useSideChatStore(s => activeTabId ? s.entries[activeTabId] : undefined)
  const sessions = useSessionStore((s) => s.sessions)
  const [panel, setPanel] = useState<'menu' | 'bypass' | 'auto' | 'saving'>()
  const open = panel === 'menu'
  const autoConsentPending = panel === 'saving'
  const [initialFocus, setInitialFocus] = useState<'first' | 'last'>('first')
  const consentRequest = useRef<symbol>()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const PERMISSION_ITEMS: Array<{
    value: PermissionMode
    label: string
    description: string
    color?: string
    /** Display-only flag on the row; carries no behaviour. */
    badge?: { tone: 'warning' | 'danger'; label: string }
  }> = [
    {
      value: 'default',
      label: t('permMode.askPermissions'),
      description: t('permMode.askPermDesc'),
    },
    {
      value: 'acceptEdits',
      label: t('permMode.autoAccept'),
      description: t('permMode.autoAcceptDesc'),
    },
    {
      value: 'auto',
      label: t('permMode.autoMode'),
      description: t('permMode.autoModeDesc'),
      badge: workspace ? undefined : { tone: 'warning', label: t('permMode.badge.optIn') },
    },
    {
      value: 'plan',
      label: t('permMode.planMode'),
      description: t('permMode.planModeDesc'),
    },
    {
      value: 'bypassPermissions',
      label: t('permMode.bypass'),
      description: t('permMode.bypassDesc'),
      color: 'text-[var(--color-error)]',
      badge: { tone: 'danger', label: t('permMode.badge.risky') },
    },
  ]

  const activeSession = activeTabId
    ? sessions.find((s) => s.id === activeTabId)
    : null
  const currentMode = useResolvedPermissionMode(sessionId, value)
  const modeLabel = t(PERMISSION_MODE_LABEL_KEYS[currentMode])
  const workDir = workDirProp || activeSession?.workDir || sideChat?.workDir || '~'
  // A quiet 28px chip on the composer row (risk dot + label + chevron); the
  // compact desktop form keeps only the mode glyph, and the phone form grows
  // to the 44px touch target.
  // Plan mode shares the default's green dot but is not the default: it stops
  // the agent from editing, so it is named rather than reduced to a glyph.
  const glyphOnly = compact || (trigger === 'quiet' && currentMode === 'default')
  const compactButtonClass = glyphOnly
    ? isMobile
      ? 'h-11 w-11 justify-center rounded-[var(--radius-md)] p-0'
      : 'h-7 w-7 justify-center rounded-[var(--radius-sm)] p-0'
    : 'h-7 gap-1.5 rounded-[var(--radius-sm)] px-2 text-xs'
  const TriggerIcon = MODE_ICONS[currentMode]
  // Generated, not hard-coded: the previous literal id was rendered by both the
  // sheet branch and the desktop branch, so `aria-controls` pointed at whichever
  // duplicate the browser resolved first.
  const menuId = useId()

  const canConfigure = engine?.state !== 'active' || (engine.canConfigure && !!runtimeModes?.length)
  const modePolicy = engine?.state === 'active' ? runtimeModes?.join(',') : undefined
  const closePanel = useCallback(() => setPanel(undefined), [])

  // Consent belongs to the host, parent tab, and workspace that displayed it.
  // Starting another turn in that same session still permits a mode change.
  useLayoutEffect(() => {
    setPanel(undefined)
    return () => { consentRequest.current = undefined }
  }, [owner, selectedTabId, sessionId, workDir, currentMode, isControlled, disabled, canConfigure, modePolicy])

  const canInteract = useCallback((mode?: PermissionMode) => {
    if (owner.aborted || disabled || !canConfigure || selectedTabId !== useTabStore.getState().activeTabId) return false
    if (isControlled || !activeTabId) return true
    // A server update can change the mode or withdraw a capability before React commits.
    const live = useChatStore.getState().sessions[activeTabId]
    if (live?.permissionMode && live.permissionMode !== currentMode) return false
    if (live?.antigravity?.state !== 'active') return true
    const offered = live.runtimeSnapshot?.configuration?.permissionModes
    return !!live.antigravity.canConfigure && !!offered?.some(candidate => !mode || candidate === mode)
  }, [owner, disabled, canConfigure, selectedTabId, isControlled, activeTabId, currentMode])

  const openMenu = useCallback((focus: 'first' | 'last' = 'first') => {
    if (!canInteract() || consentRequest.current) return
    setInitialFocus(focus)
    setPanel('menu')
  }, [canInteract])

  useImperativeHandle(handleRef, () => ({ open: openMenu }), [openMenu])

  const { position, closePicker } = usePickerPopover({
    open: open && !isMobile,
    triggerRef,
    panelRef: menuRef,
    onClose: closePanel,
    align: menuAlign === 'right' ? 'end' : 'start',
    width: 340,
    gap: 8,
    margin: 16,
    preferredHeight: menuPlacement === 'bottom' ? 320 : Infinity,
  })

  const onMenuKeyDown = useMenuKeyboard({
    open: open && !isMobile && !!position,
    menuRef,
    triggerRef,
    initialFocus,
    onClose: closePicker,
  })

  if (!canConfigure) return null
  const applyMode = (mode: PermissionMode) => {
    if (canInteract(mode)) {
      if (isControlled) onChange?.(mode)
      else if (activeTabId) setSessionPermissionMode(activeTabId, mode)
    }
    closePanel()
  }

  const confirmAuto = async () => {
    if (consentRequest.current) return
    if (!canInteract('auto')) return closePanel()
    const request = Symbol()
    consentRequest.current = request
    setPanel('saving')
    try {
      // The phone bridge permits a mode change, never a saved prompt exemption.
      if (!workspace && !autoModeOptInAccepted) await acceptAutoModeOptIn()
      if (consentRequest.current === request) applyMode('auto')
    } catch (error) {
      if (consentRequest.current !== request) return
      if (!canInteract('auto')) return closePanel()
      setPanel('auto')
      useUIStore.getState().addToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('common.error'),
      })
    } finally {
      if (consentRequest.current === request) consentRequest.current = undefined
    }
  }

  const availableModes = PERMISSION_ITEMS.filter(item => {
    if (item.value === 'plan' && (lean || (!isControlled && activeSession?.agentProfile === 'lean'))) return false
    return engine?.state !== 'active' || runtimeModes?.some(mode => mode === item.value)
  })
  const permissionItems = (
    <>
      {availableModes.map((item) => (
        <button
          key={item.value}
          type="button"
          tabIndex={isMobile ? undefined : -1}
          role="menuitem"
          aria-current={item.value === currentMode || undefined}
          aria-labelledby={`${menuId}-${item.value}-label`}
          aria-describedby={item.badge
            ? `${menuId}-${item.value}-badge ${menuId}-${item.value}-description`
            : `${menuId}-${item.value}-description`}
          onClick={() => {
            if (!canInteract(item.value)) return closePanel()
            if (item.value === 'auto' && item.value !== currentMode) return setPanel('auto')
            if (item.value === 'bypassPermissions') return setPanel('bypass')
            applyMode(item.value)
          }}
          className={`${COMPOSER_MENU_ITEM} [overflow-wrap:anywhere] ${isMobile ? 'min-h-11' : ''} ${item.value === currentMode ? COMPOSER_MENU_ITEM_ACTIVE : ''}`}
        >
          {/* Fixed 20px box so every title starts on the same column whatever
              the glyph's own width. */}
          <span
            data-mode-icon={item.value}
            className={`mt-0.5 flex w-5 shrink-0 self-start justify-center ${item.color || 'text-[var(--color-text-tertiary)]'}`}
          >
            <ItemIcon mode={item.value} />
          </span>
          <div className="grid min-w-0 flex-1 gap-px">
            <div className="flex flex-wrap items-center gap-2">
              <span id={`${menuId}-${item.value}-label`} className="font-medium">{item.label}</span>
              {item.badge && (
                // `pill={false}` gives the handoff's 6px corner; the pill shape
                // is reserved for status chips elsewhere.
                <Badge id={`${menuId}-${item.value}-badge`} tone={item.badge.tone} size="xs" pill={false}>
                  {item.badge.label}
                </Badge>
              )}
            </div>
            <div id={`${menuId}-${item.value}-description`} className="text-xs leading-snug text-[var(--color-text-secondary)]">
              {item.description}
            </div>
          </div>
          {item.value === currentMode && (
            <Check aria-hidden="true" size={14} strokeWidth={1.75} className="mt-0.5 shrink-0 self-start text-[var(--color-brand)]" />
          )}
        </button>
      ))}
    </>
  )

  const showTrigger = trigger !== 'elevatedOnly' || MODE_DOT_TONE[currentMode] !== 'success'

  return (
    <div className="relative">
      {showTrigger ? (
      <button
        type="button"
        ref={triggerRef}
        onKeyDown={event => {
          if (isMobile || isImeComposing(event.nativeEvent)) return
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          openMenu(event.key === 'ArrowUp' ? 'last' : 'first')
        }}
        onClick={() => {
          if (open) closePanel()
          else openMenu()
        }}
        disabled={disabled}
        aria-label={modeLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={glyphOnly ? modeLabel : undefined}
        // `shrink-0` / `whitespace-nowrap`: it shares the composer toolbar with
        // the run-location pill, whose branch name can be arbitrarily long.
        // Without these the label wrapped to two lines and grew the whole row.
        className={`flex shrink-0 items-center whitespace-nowrap text-[var(--color-text-secondary)] transition-colors duration-150 ease-out hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
          open ? 'bg-[var(--color-surface-hover)] text-[var(--color-text-primary)]' : ''
        } ${compactButtonClass} ${workspace ? 'min-h-11 min-w-11 max-w-full' : ''} disabled:cursor-wait disabled:opacity-60`}
      >
        {glyphOnly ? (
          <TriggerIcon data-mode-icon={currentMode} aria-hidden="true" size={isMobile ? 18 : 14} strokeWidth={1.75} />
        ) : (
          <StatusDot tone={MODE_DOT_TONE[currentMode]} data-testid="permission-mode-dot" />
        )}
        {!glyphOnly && (
          <>
            <span className="truncate">{modeLabel}</span>
            <ChevronDown aria-hidden="true" size={12} strokeWidth={1.75} className="text-[var(--color-text-tertiary)]" />
          </>
        )}
      </button>
      ) : null}

      {open && (
        isMobile ? (
          <MobileBottomSheet
            open={open}
            onClose={closePanel}
            title={t('permMode.executionPermissions')}
            closeLabel={t('tabs.close')}
            ariaLabel={t('permMode.executionPermissions')}
            contentClassName="py-2"
          >
            <div id={menuId} role="menu" aria-label={t('permMode.executionPermissions')}>
              {permissionItems}
            </div>
          </MobileBottomSheet>
        ) : position && createPortal(
          <div
            id={menuId}
            ref={menuRef}
            role="menu"
            aria-labelledby={`${menuId}-title`}
            onKeyDown={event => {
              if (isImeComposing(event.nativeEvent)) event.stopPropagation()
              else onMenuKeyDown(event)
            }}
            style={position}
            className={`fixed z-[var(--z-dropdown)] overflow-y-auto overscroll-contain ${COMPOSER_POPOVER}`}
          >
            <div id={`${menuId}-title`} className={COMPOSER_MENU_SECTION}>
              {t('permMode.executionPermissions')}
            </div>
            {permissionItems}
          </div>,
          document.body,
        )
      )}

      <ActionDialog
        open={panel === 'bypass'}
        onClose={closePanel}
        title={t('permMode.enableBypassTitle')}
        width={420}
        body={(
          <div className="space-y-3">
            <p className="text-xs font-medium text-[var(--color-error)]">
              {t('permMode.enableBypassSubtitle')}
            </p>
            <p
              className="text-xs leading-relaxed text-[var(--color-text-secondary)]"
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(t('permMode.enableBypassBody')) }}
            />
            <div className="flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2" title={workDir}>
              <Folder aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
              <code className="truncate font-mono text-xs text-[var(--color-text-primary)]">{workDir}</code>
            </div>
            <ul className="space-y-1.5 text-xs text-[var(--color-text-secondary)]">
              <li className="flex items-start gap-2">
                <Check aria-hidden="true" size={14} strokeWidth={2} className="mt-0.5 shrink-0 text-[var(--color-error)]" />
                {t('permMode.permReadWrite')}
              </li>
              <li className="flex items-start gap-2">
                <Check aria-hidden="true" size={14} strokeWidth={2} className="mt-0.5 shrink-0 text-[var(--color-error)]" />
                {t('permMode.permShell')}
              </li>
              <li className="flex items-start gap-2">
                <Check aria-hidden="true" size={14} strokeWidth={2} className="mt-0.5 shrink-0 text-[var(--color-error)]" />
                {t('permMode.permPackages')}
              </li>
            </ul>
          </div>
        )}
        actions={[
          {
            label: t('common.cancel'),
            onClick: closePanel,
            variant: 'secondary',
          },
          {
            label: t('permMode.enableBypassBtn'),
            onClick: () => applyMode('bypassPermissions'),
            variant: 'danger',
          },
        ]}
      />

      <AutoModeOptInDialog
        open={panel === 'auto' || autoConsentPending}
        loading={autoConsentPending}
        onClose={() => { if (!consentRequest.current) closePanel() }}
        onConfirm={confirmAuto}
      />
    </div>
  )
})
