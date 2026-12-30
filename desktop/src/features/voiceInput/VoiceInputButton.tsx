import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { Mic, X } from 'lucide-react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useRoomAbove } from '@/hooks/useRoomAbove'
import { useTranslation } from '@/i18n'
import type { TranslationKey } from '@/i18n/locales/en'
import { cx } from '@/lib/cx'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import {
  selectActiveVoiceProvider,
  selectVoiceInputNeedsModel,
  selectVoiceInputReady,
  useVoiceInputStore,
} from '@/stores/voiceInputStore'
import { isVoiceCaptureSupported } from './recorder'
import { selectActiveVoiceShortcut, useVoiceShortcutStore } from './shortcutPreference'
import { voiceShortcutText } from './shortcutText'
import type { ComposerDictation, DictationIssue } from './useComposerDictation'
import { VoiceCorrectionNotice } from './VoiceCorrectionNotice'

type VoiceInputButtonProps = {
  dictation: ComposerDictation
  /** The composer cannot take text right now; a held result must wait. */
  blocked?: boolean
  /** 44px touch target, matching the composer's other mobile controls. */
  mobile?: boolean
}

const ISSUE_KEYS: Record<DictationIssue, TranslationKey> = {
  permission: 'voice.composer.error.permission',
  noDevice: 'voice.composer.error.noDevice',
  deviceBusy: 'voice.composer.error.deviceBusy',
  unavailable: 'voice.composer.error.unavailable',
  interrupted: 'voice.composer.error.interrupted',
  notReady: 'voice.composer.error.notReady',
  invalidAudio: 'voice.composer.error.invalidAudio',
  unknownProvider: 'voice.composer.error.unknownProvider',
  failed: 'voice.composer.error.failed',
  noSpeech: 'voice.composer.error.noSpeech',
  tooShort: 'voice.composer.error.tooShort',
}

/** Nothing was wrong; there was just nothing to write. */
const SOFT_ISSUES = new Set<DictationIssue>(['noSpeech', 'tooShort'])
const ISSUE_TIMEOUT_MS = 8_000

// Leave the editor selection in place until an explicit insert.
const keepCaret = (event: MouseEvent<HTMLButtonElement>) => event.preventDefault()

function DictationFeedback({ dictation, mobile, blocked, onDismiss }: VoiceInputButtonProps & {
  onDismiss: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const t = useTranslation()
  const { issue, dismissIssue, pendingText } = dictation
  const [measure, maxHeight, side, width] = useRoomAbove<HTMLDivElement>({
    align: 'right',
    allowBelow: true,
    preferredHeight: issue ? 96 : 224,
  })
  const [focused, setFocused] = useState(false)
  const [hovered, setHovered] = useState(false)

  useEffect(() => {
    if (!issue || focused || hovered) return
    const timer = setTimeout(dismissIssue, ISSUE_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [dismissIssue, focused, hovered, issue])

  const panel = cx(
    'absolute right-0 z-[var(--z-popover)] overflow-y-auto overscroll-contain rounded-[var(--radius-lg)] shadow-[var(--shadow-overlay)]',
    side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2',
  )

  if (issue) {
    return (
      <div
        ref={measure}
        data-testid="voice-input-issue"
        style={{ maxHeight, maxWidth: width == null ? undefined : `min(20rem, ${width}px)` }}
        onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(true) }}
        onPointerLeave={() => setHovered(false)}
        className={cx(
          panel, 'flex w-max items-start gap-2 py-1 pl-3 pr-1 text-xs',
          SOFT_ISSUES.has(issue)
            ? 'bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]'
            : 'bg-[var(--color-error-container)] text-[var(--color-on-error-container)]',
        )}
      >
        <span role="alert" className="my-auto min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">{t(ISSUE_KEYS[issue])}</span>
        <IconButton
          icon={<X size={mobile ? 18 : 14} strokeWidth={1.75} aria-hidden="true" />}
          label={t('voice.composer.dismiss')}
          size={mobile ? '2xl' : 'sm'}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onMouseDown={keepCaret}
          onClick={onDismiss}
        />
      </div>
    )
  }

  const actionSize = mobile ? 'min-h-11 min-w-11' : undefined
  return (
    <div
      ref={measure}
      role="group"
      aria-label={t('voice.composer.pendingTitle')}
      data-testid="voice-input-pending"
      style={{ maxHeight, maxWidth: width }}
      className={cx(panel, 'w-72 border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-3')}
    >
      <p className="text-xs text-[var(--color-text-tertiary)]">{t('voice.composer.pendingHint')}</p>
      <p data-testid="voice-input-pending-text" className="my-2 line-clamp-4 break-words text-sm text-[var(--color-text-primary)]">
        {pendingText}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" className={actionSize} onMouseDown={keepCaret} onClick={onDismiss}>
          {t('voice.composer.discard')}
        </Button>
        <Button
          variant="tonal"
          size="sm"
          className={actionSize}
          disabled={blocked}
          onMouseDown={keepCaret}
          onClick={dictation.insertPending}
        >
          {t('voice.composer.insertText')}
        </Button>
      </div>
    </div>
  )
}

/**
 * The composer's dictation control. The packaged phone view uses only a
 * paired computer's ready model. Downloads and settings belong to the desktop.
 *
 * Once the model is downloaded it starts a dictation and reports how the last
 * one ended (an issue, or text held back from the draft); while one is under
 * way the composer hides its toolbar, this button with it, and shows
 * `VoiceRecordingBar` instead. Until then it opens Settings → Voice input,
 * where the download is — the model is never fetched behind the user's back.
 *
 * Never in the browser (H5): over the usual plain-HTTP LAN address the page is
 * not a secure context, so the browser offers no microphone at all; the HTTPS
 * path has not been verified on phones; and the H5 settings have no voice page
 * to send anyone to.
 */
export function VoiceInputButton({ dictation, blocked = false, mobile = false }: VoiceInputButtonProps) {
  const t = useTranslation()
  const phone = isPhoneWorkspaceMode()
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal, connectionSignal)
  const workspace = getPhoneWorkspace()
  const available = phone
    ? workspace?.connected && workspace.voice && workspace.projectRoot === undefined
    : isDesktopRuntime()
  const supported = available && isVoiceCaptureSupported()
  const microphoneRef = useRef<HTMLButtonElement>(null)
  const ready = useVoiceInputStore(selectVoiceInputReady)
  const needsModel = useVoiceInputStore(selectVoiceInputNeedsModel) && !phone
  const modelPhase = useVoiceInputStore(state => selectActiveVoiceProvider(state)?.preparation.phase)
  const loadCatalog = useVoiceInputStore(state => state.loadCatalog)
  const shortcut = useVoiceShortcutStore(selectActiveVoiceShortcut)
  const platform = useVoiceShortcutStore(state => state.platform)
  const { phase, issue, pendingText, correctionNotice } = dictation

  useEffect(() => {
    if (owner.aborted || !supported) return
    void loadCatalog()
    if (!phone) return
    // A model can become ready on the computer while the phone is away.
    const refresh = () => {
      if (!owner.aborted && !document.hidden && !useVoiceInputStore.getState().loading) void loadCatalog({ force: true })
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [loadCatalog, owner, phone, supported])

  const engaged = phase !== 'idle' || pendingText !== null || issue !== null || correctionNotice !== null
  if (!supported || (!ready && !needsModel && !engaged)) return null

  const openVoiceSettings = () => {
    useUIStore.getState().setPendingSettingsTab('voice')
    useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
  }
  const dismissFeedback = (event: MouseEvent<HTMLButtonElement>) => {
    // Only move focus if closing the feedback would remove the focused control.
    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
      if (ready || needsModel) microphoneRef.current?.focus({ preventScroll: true })
      else dictation.focusComposer()
    }
    if (issue) dictation.dismissIssue()
    else dictation.dismissPending()
  }
  const label = !needsModel
    ? shortcut && !phone
      ? t('voice.composer.startWithShortcut', { shortcut: voiceShortcutText(shortcut, platform, t) })
      : t('voice.composer.start')
    : modelPhase === 'downloading' || modelPhase === 'verifying'
      ? t('voice.composer.modelDownloading')
      : t('voice.composer.needsModel')

  return (
    <div data-testid="voice-input" className="relative flex shrink-0 items-center">
      <IconButton
        ref={microphoneRef}
        icon={<Mic size={mobile ? 20 : 16} strokeWidth={1.75} aria-hidden="true" />}
        label={label}
        size={mobile ? '2xl' : 'md'}
        tone="secondary"
        disabled={phone && !ready}
        data-needs-model={needsModel || undefined}
        onMouseDown={keepCaret}
        onClick={() => {
          // A click can arrive after the connection ends but before React removes this button.
          if (owner.aborted) return
          if (needsModel) openVoiceSettings()
          else dictation.toggle()
        }}
      />

      {(issue || pendingText !== null) && (
        <DictationFeedback dictation={dictation} mobile={mobile} blocked={blocked} onDismiss={dismissFeedback} />
      )}

      {correctionNotice && <VoiceCorrectionNotice dictation={dictation} onOpenSettings={openVoiceSettings} />}
    </div>
  )
}
