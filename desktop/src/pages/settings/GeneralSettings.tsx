import { useState, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { FolderOpen, RotateCw } from 'lucide-react'
import {
  useSettingsStore,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MIN,
  UI_ZOOM_MAX,
  UI_ZOOM_STEP,
} from '../../stores/settingsStore'
import { useTranslation } from '../../i18n'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { AgentAutomationSettings, type PhoneAutomation } from '@/components/settings/AgentAutomationSettings'
import { Input } from '@/components/ui/Input'
import { SettingsRange } from '@/components/settings/SettingsRange'
import { Button } from '@/components/ui/Button'
import {
  SettingsBlock,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
  SettingsSwitchRow,
  SettingsSwitchStatus,
} from '@/components/settings/SettingsSection'
import { Dropdown } from '@/components/ui/Dropdown'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SelectField } from '@/components/ui/SelectField'
import { AgentPreferences, PickerButton, RuntimeBehaviorSettings, useSettingsConnection } from './RuntimeBehaviorSettings'
import { isAutoCompactPercent, isMaxConcurrentSubagents } from '../../types/settings'
import { AppearancePicker } from './AppearancePicker'
import { WorkbenchSettings } from './WorkbenchSettings'
import { ThemeSettings } from './ThemeSettings'
import type { NetworkProxyMode, WebSearchMode, ChatSendBehavior } from '../../types/settings'
import type { Locale } from '../../i18n'
import { useUIStore } from '../../stores/uiStore'
import { useOpenTargetStore } from '../../stores/openTargetStore'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { getDesktopHost } from '../../lib/desktopHost'
import { getDesktopNotificationPermission, notifyDesktop, getDesktopNotificationPlatform, openDesktopNotificationSettings, requestDesktopNotificationPermission, type DesktopNotificationPermission } from '../../lib/desktopNotifications'
import { NetworkTimeoutField } from './NetworkTimeoutField'
import { useNetworkDraft } from './useNetworkDraft'
import { webSearchModeItems } from './shared'
import { isTouchH5Document } from '../../lib/touchH5'
import { RemoteBrowserSettings } from '../BrowserUseSettings'
import { ChatAppearanceSettings } from './ChatAppearanceSettings'
import { TabBehaviorSettings } from './TabBehaviorSettings'
import { LeanModeSettings } from './LeanModeSettings'
import { PreventSleepSettings } from './PreventSleepSettings'
import { IdlePowerSettings } from './IdlePowerSettings'
import { SettingsHelpTopic } from './SettingsHelpTopic'
import { SessionRetentionSettings } from './SessionRetentionSettings'

// An OS prompt can outlive this panel and the connection that started it.
let pendingNotificationPrompt: Promise<DesktopNotificationPermission> | undefined

export function GeneralSettings({ phoneAutomation, onBrowserVisibilityChange }: {
  phoneAutomation?: PhoneAutomation
  onBrowserVisibilityChange?: (visible: boolean) => void
}) {
  const workspace = getPhoneWorkspace()
  const paired = !!workspace && (workspace.remote || !workspace.projectRoot)
  const browserSection = useRef<HTMLDivElement>(null)
  const {
    nextPromptSuggestionsEnabled,
    setNextPromptSuggestionsEnabled,
    autoCompactPercent,
    setAutoCompactPercent,
    outputLimitRetry,
    setOutputLimitRetry,
    maxConcurrentSubagents,
    setMaxConcurrentSubagents,
    locale,
    setLocale,
    chatSendBehavior,
    setChatSendBehavior,
    desktopNotificationsEnabled,
    desktopNotificationsSaveStatus,
    setDesktopNotificationsEnabled,
    traceCapture,
    setTraceCaptureEnabled,
    responseLanguage,
    setResponseLanguage,
    appMode,
    appModeRequiresRestart,
    fetchAppMode,
    uiZoom,
    setUiZoom,
    proxyManagedSettingsWarning,
  } = useSettingsStore()
  const { connection, owner } = useSettingsConnection()
  const t = useTranslation()
  const network = useNetworkDraft()
  const { webSearchDraft } = network
  const [notificationPermission, setNotificationPermission] = useState<DesktopNotificationPermission>('default')
  const [notificationActionRunning, setNotificationActionRunning] = useState(false)
  const notificationIntent = useRef(0)
  const [promptSuggestionsConfirmOpen, setPromptSuggestionsConfirmOpen] = useState(false)
  const [promptSuggestionsSaving, setPromptSuggestionsSaving] = useState(false)
  const [compactDraft, setCompactDraft] = useState<string | null>(null)
  const [pendingOutputRetry, setPendingOutputRetry] = useState<typeof outputLimitRetry | null>(null)
  const [outputRetryFailed, setOutputRetryFailed] = useState(false)
  const [compactSaving, setCompactSaving] = useState(false)
  const [compactError, setCompactError] = useState<'Invalid' | 'SaveFailed' | null>(null)
  const [subagentLimitInput, setSubagentLimitInput] = useState(String(maxConcurrentSubagents ?? ''))
  const [subagentLimitSaving, setSubagentLimitSaving] = useState(false)
  const [subagentLimitError, setSubagentLimitError] = useState<string | null>(null)
  const [storageOpenError, setStorageOpenError] = useState<string | null>(null)
  const [uiZoomDraft, setUiZoomDraft] = useState(uiZoom)
  const [isUiZoomDragging, setIsUiZoomDragging] = useState(false)
  const isUiZoomDraggingRef = useRef(false)
  const addToast = useUIStore((s) => s.addToast)
  const openTargets = useOpenTargetStore((s) => s.targets)
  const ensureOpenTargets = useOpenTargetStore((s) => s.ensureTargets)
  const editorTargetId = useOpenTargetStore((s) => s.editorTargetId)
  const setEditorTargetId = useOpenTargetStore((s) => s.setEditorTargetId)
  const detectedEditors = useMemo(
    () => openTargets.filter((target) => target.kind === 'ide'),
    [openTargets],
  )
  const uiZoomPercent = Math.round(uiZoomDraft * 100)
  const activeConfigDir = appMode.activeConfigDir ?? (appMode.mode === 'portable' ? appMode.portableDir : null)
  const configDirSource = appMode.configDirSource ?? (appMode.mode === 'portable' ? 'portable' : 'system')
  const isEnvironmentConfigDir = configDirSource === 'environment'

  useLayoutEffect(() => {
    const section = browserSection.current
    if (!section || !onBrowserVisibilityChange) return
    // The remote switch already checks the grant and handles retries and revocation.
    const update = () => onBrowserVisibilityChange(!!section.querySelector('[role="switch"]'))
    const observer = new MutationObserver(update)
    observer.observe(section, { childList: true, subtree: true })
    update()
    return () => {
      observer.disconnect()
      onBrowserVisibilityChange(false)
    }
  }, [workspace, connection, onBrowserVisibilityChange])

  useEffect(() => {
    if (!workspace) void ensureOpenTargets()
  }, [ensureOpenTargets, workspace])

  useLayoutEffect(() => {
    setSubagentLimitInput(String(maxConcurrentSubagents ?? ''))
  }, [maxConcurrentSubagents, owner])

  useLayoutEffect(() => {
    setCompactDraft(null)
    setCompactSaving(false)
    setCompactError(null)
    setPendingOutputRetry(null)
    setOutputRetryFailed(false)
    setSubagentLimitSaving(false)
    setSubagentLimitError(null)
  }, [owner])

  async function saveOutputRetry(value: typeof outputLimitRetry) {
    if (owner.aborted || pendingOutputRetry !== null) return
    setPendingOutputRetry(value)
    setOutputRetryFailed(false)
    try {
      await setOutputLimitRetry(value)
    } catch {
      if (!owner.aborted) setOutputRetryFailed(true)
    } finally {
      if (!owner.aborted) setPendingOutputRetry(null)
    }
  }

  async function saveCompactPercent() {
    if (owner.aborted || compactDraft === null) return
    const input = compactDraft.trim()
    const value = input === '' ? null : Number(input)
    if (!/^\d*$/.test(input) || !isAutoCompactPercent(value)) {
      setCompactError('Invalid')
      return
    }
    setCompactSaving(true)
    try {
      await setAutoCompactPercent(value)
      if (owner.aborted) return
      setCompactDraft(null)
      setCompactError(null)
    } catch {
      if (!owner.aborted) setCompactError('SaveFailed')
    } finally {
      if (!owner.aborted) setCompactSaving(false)
    }
  }

  async function handleSubagentLimitSave() {
    if (owner.aborted) return
    const input = subagentLimitInput.trim()
    const value = input === '' ? null : Number(input)
    if ((input !== '' && !/^\d+$/.test(input)) || !isMaxConcurrentSubagents(value)) {
      setSubagentLimitError(t('settings.general.subagentConcurrencyInvalid'))
      return
    }
    setSubagentLimitSaving(true)
    setSubagentLimitError(null)
    try {
      await setMaxConcurrentSubagents(value)
    } catch {
      if (!owner.aborted) setSubagentLimitError(t('settings.general.subagentConcurrencySaveFailed'))
    } finally {
      if (!owner.aborted) setSubagentLimitSaving(false)
    }
  }

  useEffect(() => {
    if (!isUiZoomDragging) {
      setUiZoomDraft(uiZoom)
    }
  }, [isUiZoomDragging, uiZoom])

  useLayoutEffect(() => {
    if (workspace) return
    const intent = notificationIntent.current
    const prompt = pendingNotificationPrompt
    setNotificationActionRunning(false)
    const refreshPermission = async () => {
      // On remount, read the OS state after the previous prompt. Its result
      // belongs to the old panel and cannot authorize any new side effect.
      if (prompt) await prompt
      if (owner.aborted || intent !== notificationIntent.current) return
      const permission = await getDesktopNotificationPermission()
      if (!owner.aborted && intent === notificationIntent.current) setNotificationPermission(permission)
    }
    void refreshPermission().catch(() => {})
    return () => {
      notificationIntent.current++
    }
  }, [owner, workspace])

  useEffect(() => {
    if (workspace || !isDesktopRuntime()) return
    void fetchAppMode()
  }, [fetchAppMode, workspace])

  const LANGUAGES: Array<{ value: Locale; label: string }> = [
    { value: 'en', label: 'English' },
    { value: 'zh', label: '简体中文' },
    { value: 'zh-TW', label: '繁體中文' },
    { value: 'jp', label: '日本語' },
    { value: 'kr', label: '한국어' },
  ]

  const RESPONSE_LANGUAGES: Array<{ value: string; label: string }> = [
    { value: '', label: t('settings.general.responseLangDefault') },
    { value: 'english', label: 'English' },
    { value: 'chinese', label: '中文 (Chinese)' },
    { value: 'japanese', label: '日本語 (Japanese)' },
    { value: 'korean', label: '한국어 (Korean)' },
    { value: 'spanish', label: 'Español (Spanish)' },
    { value: 'french', label: 'Français (French)' },
    { value: 'german', label: 'Deutsch (German)' },
    { value: 'portuguese', label: 'Português (Portuguese)' },
    { value: 'italian', label: 'Italiano (Italian)' },
    { value: 'russian', label: 'Русский (Russian)' },
    { value: 'dutch', label: 'Nederlands (Dutch)' },
    { value: 'polish', label: 'Polski (Polish)' },
    { value: 'turkish', label: 'Türkçe (Turkish)' },
    { value: 'hindi', label: 'हिन्दी (Hindi)' },
    { value: 'indonesian', label: 'Bahasa Indonesia' },
    { value: 'ukrainian', label: 'Українська (Ukrainian)' },
    { value: 'greek', label: 'Ελληνικά (Greek)' },
    { value: 'czech', label: 'Čeština (Czech)' },
    { value: 'danish', label: 'Dansk (Danish)' },
    { value: 'swedish', label: 'Svenska (Swedish)' },
    { value: 'norwegian', label: 'Norsk (Norwegian)' },
  ]
  const selectedResponseLanguageLabel =
    RESPONSE_LANGUAGES.find(({ value }) => value === responseLanguage)?.label ??
      (workspace ? responseLanguage : RESPONSE_LANGUAGES[0]!.label)

  const CHAT_SEND_BEHAVIORS: Array<{ value: ChatSendBehavior; label: string; description: string }> = [
    {
      value: 'enter',
      label: t('settings.general.chatSendBehaviorEnter'),
      description: t('settings.general.chatSendBehaviorEnterDescription'),
    },
    {
      value: 'modifierEnter',
      label: t('settings.general.chatSendBehaviorModifier'),
      description: t('settings.general.chatSendBehaviorModifierDescription'),
    },
  ]

  const notificationPlatform = getDesktopNotificationPlatform()
  const canOpenNotificationSettings = isDesktopRuntime() &&
    (notificationPlatform === 'darwin' || notificationPlatform === 'win32')
  const notificationStatusLabel: Record<DesktopNotificationPermission, string> = {
    granted: t('settings.general.notificationsStatusGranted'),
    denied: isDesktopRuntime()
      ? t('settings.general.notificationsStatusDenied')
      : t('settings.general.notificationsBrowserDenied'),
    default: t('settings.general.notificationsStatusDefault'),
    unsupported: t('settings.general.notificationsStatusUnsupported'),
  }

  const handleNotificationAction = async (enabled?: boolean) => {
    if (owner.aborted) return
    const manual = enabled === undefined
    const promptAtStart = pendingNotificationPrompt
    const intent = ++notificationIntent.current
    const isCurrent = () => !owner.aborted && intent === notificationIntent.current
    const canRequest = () => {
      const { desktopNotificationsEnabled, desktopNotificationsSaveStatus } = useSettingsStore.getState()
      return isCurrent() && desktopNotificationsEnabled && desktopNotificationsSaveStatus !== 'saving'
        && (manual || desktopNotificationsSaveStatus !== 'failed')
    }
    setNotificationActionRunning(true)
    try {
      if (!manual) {
        await setDesktopNotificationsEnabled(enabled)
        if (!enabled) return
      }
      if (!canRequest()) return
      const existing = promptAtStart ?? pendingNotificationPrompt
      if (!existing && manual && notificationPermission === 'denied') {
        if (canOpenNotificationSettings) await openDesktopNotificationSettings()
        return
      }

      // A prompt can finish while the switch is saving. Never replay it or
      // send a second test notification on behalf of a newer intent.
      if (existing) await existing
      if (!canRequest()) return
      let permission = await getDesktopNotificationPermission()
      if (!canRequest()) return
      if (existing || pendingNotificationPrompt) {
        setNotificationPermission(permission)
        return
      }
      if (permission === 'default') {
        pendingNotificationPrompt = requestDesktopNotificationPermission()
        try {
          permission = await pendingNotificationPrompt
        } finally {
          pendingNotificationPrompt = undefined
        }
      }
      if (!canRequest()) return
      setNotificationPermission(permission)
      if (permission === 'granted' && (manual || notificationPlatform !== 'win32')) {
        await notifyDesktop({
          title: t('settings.general.notificationsTestTitle'),
          body: t('settings.general.notificationsTestBody'),
        }).catch(() => false)
      }
      if (manual && permission === 'denied' && canOpenNotificationSettings) await openDesktopNotificationSettings()
    } catch {
      // The host may already have received the request. Never retry it implicitly.
      if (isCurrent()) setNotificationPermission('unsupported')
    } finally {
      if (isCurrent()) setNotificationActionRunning(false)
    }
  }

  const handlePromptSuggestionsToggle = (enabled: boolean) => {
    // Each suggestion is an extra model request: explain the cost before saving.
    if (enabled) {
      setPromptSuggestionsConfirmOpen(true)
      return
    }
    void setNextPromptSuggestionsEnabled(false).catch(() => {
      addToast({ type: 'error', message: t('settings.general.promptSuggestionsSaveFailed') })
    })
  }

  const confirmPromptSuggestionsEnable = async () => {
    setPromptSuggestionsSaving(true)
    try {
      await setNextPromptSuggestionsEnabled(true)
      setPromptSuggestionsConfirmOpen(false)
    } catch {
      addToast({ type: 'error', message: t('settings.general.promptSuggestionsSaveFailed') })
    } finally {
      setPromptSuggestionsSaving(false)
    }
  }

  const openDataDirectory = async () => {
    if (!activeConfigDir) return
    setStorageOpenError(null)
    try {
      await getDesktopHost().shell.openPath(activeConfigDir)
    } catch (error) {
      setStorageOpenError(error instanceof Error ? error.message : t('settings.general.storageOpenError'))
    }
  }

  const setUiZoomDraggingState = (dragging: boolean) => {
    isUiZoomDraggingRef.current = dragging
    setIsUiZoomDragging(dragging)
  }

  const commitUiZoom = (value: number) => {
    const nextZoom = Number.isFinite(value) ? value : UI_ZOOM_DEFAULT
    setUiZoomDraggingState(false)
    setUiZoomDraft(nextZoom)
    setUiZoom(nextZoom)
  }

  const uiZoomShortcuts = (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
      <span>{t('settings.general.uiZoomShortcutHint')}</span>
      {[
        { platform: t('settings.general.uiZoomShortcutMac'), modifier: '⌘' },
        { platform: t('settings.general.uiZoomShortcutWindows'), modifier: 'Ctrl' },
      ].map(({ platform, modifier }) => (
        <span key={modifier} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
          <span className="text-[var(--color-text-secondary)]">{platform}</span>
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
            {['+', '-', '0'].map(key => (
              <span key={key} className="inline-flex items-center gap-1">
                <span className="inline-flex items-center gap-1">
                  <kbd className="settings-zoom-kbd">{modifier}</kbd>
                  <kbd className="settings-zoom-kbd">{key}</kbd>
                </span>
                {key !== '0' && <span aria-hidden="true">/</span>}
              </span>
            ))}
          </span>
        </span>
      ))}
      <span>{t('settings.general.uiZoomShortcutResetHint')}</span>
    </div>
  )

  const uiZoomSection = (
    <SettingsSection title={t('settings.general.uiZoom')} description={t('settings.general.uiZoomDescription')}>
      <SettingsGroup>
        <SettingsBlock className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <SettingsRange
              label={t('settings.general.uiZoom')}
              min={UI_ZOOM_MIN}
              max={UI_ZOOM_MAX}
              step={UI_ZOOM_STEP}
              value={uiZoomDraft}
              valueText={`${uiZoomPercent}%`}
              className="flex-[1_1_9rem]"
              preview={isUiZoomDragging ? 'dragging' : 'idle'}
              onPointerDown={() => setUiZoomDraggingState(true)}
              onPointerUp={event => commitUiZoom(event.currentTarget.valueAsNumber)}
              onPointerCancel={() => {
                setUiZoomDraggingState(false)
                setUiZoomDraft(uiZoom)
              }}
              onChange={value => {
                const nextZoom = Number.isFinite(value) ? value : UI_ZOOM_DEFAULT
                setUiZoomDraft(nextZoom)
                if (!isUiZoomDraggingRef.current) setUiZoom(nextZoom)
              }}
              onBlur={event => {
                if (uiZoomDraft !== uiZoom) commitUiZoom(event.currentTarget.valueAsNumber)
                else setUiZoomDraggingState(false)
              }}
            />
            <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-3">
              <span className="w-11 shrink-0 text-right font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                {uiZoomPercent}%
              </span>
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('settings.general.uiZoomReset')}
                title={t('settings.general.uiZoomReset')}
                onClick={() => commitUiZoom(UI_ZOOM_DEFAULT)}
                icon={<RotateCw size={12} strokeWidth={2} aria-hidden="true" />}
              >
                100%
              </Button>
            </div>
          </div>
          {uiZoomShortcuts}
        </SettingsBlock>
      </SettingsGroup>
    </SettingsSection>
  )

  const selectedProxyMode = network.proxyModes.find(mode => mode.value === network.proxy.mode)
  const selectedSendBehavior = CHAT_SEND_BEHAVIORS.find((option) => option.value === chatSendBehavior)
  const reportSaveError = () => {
    if (!owner.aborted) addToast({ type: 'error', message: t('publicAccess.genericError') })
  }

  async function saveResponseLanguage(value: string) {
    if (owner.aborted) return
    await setResponseLanguage(value)
    if (!owner.aborted && useSettingsStore.getState().responseLanguage !== value) reportSaveError()
  }

  const preferences = (
    <>
      <SettingsPageHeader title={t('settings.tab.general')} description={t('settings.general.pageDescription')} />

      {!workspace && proxyManagedSettingsWarning && (
        <div
          role="alert"
          className="mt-5 rounded-[var(--radius-lg)] bg-[var(--color-warning-container)] px-4 py-3 text-xs leading-[1.5] text-[var(--color-on-warning-container)]"
        >
          {t('settings.general.proxyManagedSettingsWarning')}
        </div>
      )}

      <SettingsSection title={t('settings.general.appearanceTitle')} description={t('settings.general.appearanceDescription')}>
        <SettingsGroup>
          <AppearancePicker />
          <WorkbenchSettings mobile={!!workspace} />
        </SettingsGroup>
      </SettingsSection>

      <ThemeSettings embedded />

      <SettingsSection title={t('settings.general.languageTitle')}>
        <SettingsGroup>
          <SettingsRow title={t('settings.general.languageTitle')} description={t('settings.general.languageDescription')}>
            <SegmentedControl<Locale>
              label={t('settings.general.languageTitle')}
              size="sm"
              className="max-sm:grid max-sm:w-full max-sm:grid-cols-3"
              value={locale}
              onChange={setLocale}
              items={LANGUAGES}
            />
          </SettingsRow>
          <SettingsRow title={t('settings.general.responseLangTitle')} description={t('settings.general.responseLangDescription')}>
            <Dropdown<string>
              key={connection}
              items={RESPONSE_LANGUAGES}
              value={responseLanguage}
              onChange={value => void saveResponseLanguage(value)}
              label={t('settings.general.responseLangTitle')}
              className="max-w-full"
              width="min(280px, calc(100vw - 16px))"
              maxHeight={320}
              align="right"
              trigger={
                <PickerButton aria-label={t('settings.general.responseLangTitle')}>
                  {selectedResponseLanguageLabel}
                </PickerButton>
              }
            />
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <ChatAppearanceSettings />

      {!workspace && uiZoomSection}

      {(workspace || !isTouchH5Document()) && <TabBehaviorSettings />}

      {/* Everything a new session starts from, in one card. */}
      <AgentPreferences key={connection}>
        <SettingsRow
          title={t('settings.general.chatSendBehaviorTitle')}
          description={selectedSendBehavior?.description ?? t('settings.general.chatSendBehaviorDescription')}
        >
          <SegmentedControl<ChatSendBehavior>
            label={t('settings.general.chatSendBehaviorTitle')}
            size="sm"
            className="max-sm:grid max-sm:w-full max-sm:grid-cols-1"
            value={chatSendBehavior}
            onChange={(value) => void setChatSendBehavior(value).catch(reportSaveError)}
            items={CHAT_SEND_BEHAVIORS.map(({ value, label }) => ({ value, label }))}
          />
        </SettingsRow>
        {/* The touch composer has no Tab key and never asks for suggestions. */}
        {!workspace && !isTouchH5Document() && (
          <SettingsSwitchRow
            title={t('settings.general.promptSuggestionsEnabled')}
            description={t('settings.general.promptSuggestionsDescription')}
            checked={nextPromptSuggestionsEnabled}
            onChange={handlePromptSuggestionsToggle}
            disabled={promptSuggestionsSaving}
          />
        )}
        <RuntimeBehaviorSettings inline>
          {!paired && <SettingsRow
            title={t('settings.general.autoCompactPercentTitle')}
            description={t('settings.general.autoCompactPercentDescription')}
            data-testid="auto-compact-percent"
          >
            <Input
              type="text"
              inputMode="numeric"
              size={workspace ? 'xl' : 'md'}
              containerClassName="w-[120px]"
              aria-label={t('settings.general.autoCompactPercentTitle')}
              placeholder={t('settings.general.autoCompactPercentDefault')}
              value={compactDraft ?? String(autoCompactPercent ?? '')}
              disabled={compactSaving}
              error={compactError ? t(`settings.general.autoCompactPercent${compactError}`) : undefined}
              onChange={(event) => {
                setCompactDraft(event.target.value)
                setCompactError(null)
              }}
            />
            <Button
              variant="secondary"
              size="base"
              disabled={compactSaving || compactDraft === null}
              onClick={() => void saveCompactPercent()}
            >
              {t('common.save')}
            </Button>
          </SettingsRow>}
          {!paired && <SettingsRow
            title={t('settings.general.outputLimitRetryTitle')}
            description={t('settings.general.outputLimitRetryDescription')}
          >
            <SelectField<typeof outputLimitRetry>
              labelHidden
              size={workspace ? 'xl' : 'lg'}
              label={t('settings.general.outputLimitRetryTitle')}
              value={pendingOutputRetry ?? outputLimitRetry}
              options={[
                { value: 'auto', label: t('settings.general.outputLimitRetryAuto') },
                { value: 'on', label: t('settings.general.outputLimitRetryOn') },
                { value: 'off', label: t('settings.general.outputLimitRetryOff') },
              ]}
              aria-disabled={pendingOutputRetry !== null}
              aria-busy={pendingOutputRetry !== null}
              className="aria-disabled:cursor-wait aria-disabled:opacity-60"
              error={outputRetryFailed ? t('settings.general.outputLimitRetrySaveFailed') : undefined}
              onChange={value => void saveOutputRetry(value)}
            />
          </SettingsRow>}
        </RuntimeBehaviorSettings>
        {/*
          Only the editors we detect, never every installed application: the menu
          offers one editor slot, and this chooses which. Hidden entirely when none
          are installed — there is nothing to pick between.
        */}
        {!workspace && detectedEditors.length > 0 && (
          <SettingsRow
            title={t('settings.general.defaultEditorTitle')}
            description={t('settings.general.defaultEditorDescription')}
          >
            <Dropdown<string>
              items={[
                { value: '', label: t('settings.general.defaultEditorAuto') },
                ...detectedEditors.map((target) => ({ value: target.id, label: target.label })),
              ]}
              value={editorTargetId ?? ''}
              onChange={(value) => setEditorTargetId(value || null)}
              width={240}
              maxHeight={320}
              align="right"
              label={t('settings.general.defaultEditorTitle')}
              trigger={
                <PickerButton aria-label={t('settings.general.defaultEditorTitle')}>
                  {detectedEditors.find((target) => target.id === editorTargetId)?.label
                    ?? t('settings.general.defaultEditorAuto')}
                </PickerButton>
              }
            />
          </SettingsRow>
        )}
        {!paired && <LeanModeSettings />}
        {paired && typeof phoneAutomation?.leanModeEnabled === 'boolean' && (
          <SettingsSwitchStatus
            title={t('settings.general.leanModeEnabled')}
            description={t('settings.general.leanModeDescription')}
            checked={phoneAutomation.leanModeEnabled}
          />
        )}
        {paired && typeof phoneAutomation?.skipWebFetchPreflight === 'boolean' && (
          <SettingsSwitchStatus
            title={t('settings.general.webFetchPreflightEnabled')}
            description={t('settings.general.webFetchPreflightDescription')}
            checked={phoneAutomation.skipWebFetchPreflight}
          />
        )}
        <AgentAutomationSettings inline phoneAutomation={phoneAutomation}>
          {!paired && <SettingsRow
            title={t('settings.general.subagentConcurrencyTitle')}
            description={t('settings.general.subagentConcurrencyDescription')}
            help={<SettingsHelpTopic topic="subagents" />}
            data-testid="subagent-concurrency-setting"
            footer={(
              <p className="text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
                {t('settings.general.subagentConcurrencyHint')}
              </p>
            )}
          >
            <Input
              type="text"
              inputMode="numeric"
              size={workspace ? 'xl' : 'md'}
              containerClassName="w-[180px]"
              aria-label={t('settings.general.subagentConcurrencyTitle')}
              placeholder={t('settings.general.subagentConcurrencyUnlimited')}
              value={subagentLimitInput}
              disabled={subagentLimitSaving}
              error={subagentLimitError ?? undefined}
              onChange={(event) => {
                // 保留非法草稿供保存时校验，避免 number 控件将 abc
                // 等输入过滤为空值后误保存为不限。
                setSubagentLimitInput(event.target.value)
                setSubagentLimitError(null)
              }}
            />
            <Button
              variant="secondary"
              size="base"
              disabled={subagentLimitSaving}
              onClick={() => void handleSubagentLimitSave()}
            >
              {t('common.save')}
            </Button>
          </SettingsRow>}
        </AgentAutomationSettings>
      </AgentPreferences>
    </>
  )

  const desktopSections = !workspace && (
    <>
      <SettingsSection title={t('settings.general.notificationsTitle')} description={t('settings.general.notificationsDescription')}>
        <SettingsGroup>
          <SettingsSwitchRow
            title={t('settings.general.notificationsEnabled')}
            description={desktopNotificationsEnabled
              ? t('settings.general.notificationsHintOn')
              : t('settings.general.notificationsHintOff')}
            checked={desktopNotificationsEnabled}
            onChange={(enabled) => void handleNotificationAction(enabled)}
          />
          {desktopNotificationsEnabled && (
            <SettingsRow
              layout="inline"
              title={<>{t('settings.general.notificationsStatus')}: {notificationStatusLabel[notificationPermission]}</>}
            >
              {(notificationPermission === 'default' || (notificationPermission === 'denied' && canOpenNotificationSettings)) && (
                <Button
                  size="base"
                  variant="secondary"
                  className="whitespace-nowrap"
                  disabled={notificationActionRunning || desktopNotificationsSaveStatus === 'saving'}
                  onClick={() => void handleNotificationAction()}
                >
                  {notificationPermission === 'denied'
                    ? t('settings.general.notificationsOpenSettings')
                    : t('settings.general.notificationsAuthorize')}
                </Button>
              )}
            </SettingsRow>
          )}
        </SettingsGroup>
      </SettingsSection>

      <PreventSleepSettings />
      <IdlePowerSettings />

      <SettingsSection title={t('settings.general.networkTitle')} description={t('settings.general.networkDescription')}>
        <SettingsGroup>
          <SettingsBlock>
            <SegmentedControl<NetworkProxyMode>
              label={t('settings.general.networkTitle')}
              className="w-full [&>button]:flex-1"
              size="sm"
              value={network.proxy.mode}
              onChange={mode => network.changeProxy({ mode })}
              items={network.proxyModes.map(({ value, label }) => ({ value, label, disabled: network.pending }))}
            />
            {selectedProxyMode && (
              <p className="mt-2 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">{selectedProxyMode.description}</p>
            )}
          </SettingsBlock>

          {network.proxy.mode === 'manual' && (
            <SettingsRow
              title={t('settings.general.networkProxyUrl')}
              htmlFor="network-proxy-url"
            >
              <Input
                id="network-proxy-url"
                size="md"
                containerClassName="w-full sm:w-[260px]"
                className="font-mono text-xs"
                disabled={network.pending}
                value={network.proxy.url}
                placeholder="http://127.0.0.1:7890"
                autoComplete="off"
                hint={t('settings.general.networkProxyUrlHint')}
                error={network.proxyError}
                onChange={event => network.changeProxy({ url: event.currentTarget.value })}
              />
            </SettingsRow>
          )}

          <NetworkTimeoutField layout="row" timeout={network.timeout} disabled={network.timeoutLocked} />

          <SettingsBlock className="flex items-center justify-between gap-4">
            <div className="min-w-0 text-xs leading-[1.5]">
              <p className="text-[var(--color-text-tertiary)]">{t('settings.general.networkScopeHint')}</p>
              {network.saveError && (
                <p id={network.saveErrorId} role="alert" className="mt-1 break-words text-[var(--color-error)]">{network.saveError}</p>
              )}
            </div>
            <Button
              size="base"
              variant="secondary"
              className="shrink-0 whitespace-nowrap"
              disabled={!network.canSave}
              aria-describedby={network.saveErrorId}
              loading={network.saving}
              onClick={network.save}
            >
              {t('settings.general.networkSave')}
            </Button>
          </SettingsBlock>

          <SettingsSwitchRow
            title={t('settings.general.webFetchPreflightEnabled')}
            help={<SettingsHelpTopic topic="webFetchPreflight" />}
            description={(
              <>
                <span>{t('settings.general.webFetchPreflightDescription')}</span>{' '}
                <span>{t('settings.general.webFetchPreflightHint')}</span>
              </>
            )}
            disabled={network.pending}
            checked={network.skipWebFetchPreflight}
            onChange={network.changePreflight}
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t('settings.general.webSearchTitle')} description={t('settings.general.webSearchDescription')}>
        <SettingsGroup>
          <SettingsBlock>
            <SegmentedControl<WebSearchMode>
              label={t('settings.general.webSearchTitle')}
              layout="fill"
              size="sm"
              value={webSearchDraft.mode ?? 'auto'}
              onChange={mode => network.changeWebSearch({ mode })}
              items={webSearchModeItems(t).map(item => ({ ...item, disabled: network.pending }))}
            />
            <p className="mt-2 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">{t('settings.general.webSearchHint')}</p>
          </SettingsBlock>
          <SettingsRow
            title={t('settings.general.webSearchTavilyKey')}
            htmlFor="web-search-tavily-key"
            description={(
              <>
                {t('settings.general.webSearchTavilyFreeHint')}{' '}
                <a
                  href="https://app.tavily.com/home"
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t('settings.general.webSearchTavilyApiKeyLink')}
                  className="whitespace-nowrap text-[var(--color-text-accent)] hover:underline"
                >
                  {t('settings.general.webSearchGetApiKey')}
                </a>
              </>
            )}
          >
            <Input
              id="web-search-tavily-key"
              type="password"
              size="md"
              containerClassName="w-full sm:w-[260px]"
              disabled={network.pending}
              value={webSearchDraft.tavilyApiKey ?? ''}
              placeholder="tvly-..."
              autoComplete="off"
              onChange={event => network.changeWebSearch({ tavilyApiKey: event.currentTarget.value })}
            />
          </SettingsRow>
          <SettingsRow
            title={t('settings.general.webSearchBraveKey')}
            htmlFor="web-search-brave-key"
            description={(
              <>
                {t('settings.general.webSearchBraveFreeHint')}{' '}
                <a
                  href="https://api-dashboard.search.brave.com/app/keys"
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t('settings.general.webSearchBraveApiKeyLink')}
                  className="whitespace-nowrap text-[var(--color-text-accent)] hover:underline"
                >
                  {t('settings.general.webSearchGetApiKey')}
                </a>
              </>
            )}
          >
            <Input
              id="web-search-brave-key"
              type="password"
              size="md"
              containerClassName="w-full sm:w-[260px]"
              disabled={network.pending}
              value={webSearchDraft.braveApiKey ?? ''}
              placeholder={t('settings.general.webSearchBravePlaceholder')}
              autoComplete="off"
              onChange={event => network.changeWebSearch({ braveApiKey: event.currentTarget.value })}
            />
          </SettingsRow>
          <SettingsRow
            title={t('settings.general.webSearchDeepSeekKey')}
            htmlFor="web-search-deepseek-key"
            description={(
              <>
                {t('settings.general.webSearchDeepSeekHint')}{' '}
                <a
                  href="https://platform.deepseek.com/api_keys"
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t('settings.general.webSearchDeepSeekApiKeyLink')}
                  className="whitespace-nowrap text-[var(--color-text-accent)] hover:underline"
                >
                  {t('settings.general.webSearchGetApiKey')}
                </a>
              </>
            )}
          >
            <Input
              id="web-search-deepseek-key"
              type="password"
              size="md"
              containerClassName="w-full sm:w-[260px]"
              disabled={network.pending}
              value={webSearchDraft.deepseekApiKey ?? ''}
              placeholder={t('settings.general.webSearchDeepSeekPlaceholder')}
              autoComplete="off"
              onChange={event => network.changeWebSearch({ deepseekApiKey: event.currentTarget.value })}
            />
          </SettingsRow>
          <SettingsBlock className="flex justify-end">
            <Button
              size="base"
              variant="secondary"
              className="whitespace-nowrap"
              disabled={!network.webSearchDirty}
              onClick={() => void network.saveWebSearch()}
            >
              {t('settings.general.webSearchSave')}
            </Button>
          </SettingsBlock>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t('settings.general.traceTitle')} description={t('settings.general.traceDescription')}>
        <SettingsGroup>
          <SettingsSwitchRow
            title={t('settings.general.traceEnabled')}
            help={<SettingsHelpTopic topic="trace" />}
            description={traceCapture.enabled ? t('settings.general.traceHintOn') : t('settings.general.traceHintOff')}
            checked={traceCapture.enabled}
            onChange={(enabled) => void setTraceCaptureEnabled(enabled)}
            footer={traceCapture.storageDir ? (
              <div className="truncate rounded-[var(--radius-sm)] bg-[var(--color-surface-container)] px-2 py-1 font-mono text-[11px] text-[var(--color-text-secondary)]">
                {traceCapture.storageDir}
              </div>
            ) : undefined}
          />
        </SettingsGroup>
      </SettingsSection>

      {/*
        Retention changes delete transcripts irreversibly and the server only
        accepts them with the desktop process token, so a paired phone browser
        would only ever see a 403 here.
      */}
      {!isTouchH5Document() && <SessionRetentionSettings key={connection} owner={owner} />}

      {isDesktopRuntime() && (
        <SettingsSection title={t('settings.general.storageTitle')}>
          <SettingsGroup>
            <SettingsRow
              title={t('settings.general.storageActiveDir')}
              description={activeConfigDir && <span className="break-all font-mono">{activeConfigDir}</span>}
              footer={(isEnvironmentConfigDir || appModeRequiresRestart || storageOpenError) ? (
                <div className="space-y-2">
                  {isEnvironmentConfigDir && <StorageNotice>{t('settings.general.storageEnvironmentHint')}</StorageNotice>}
                  {appModeRequiresRestart && <StorageNotice>{t('settings.general.storageRestartHint')}</StorageNotice>}
                  {storageOpenError && <p role="alert" className="text-xs text-[var(--color-error)]">{storageOpenError}</p>}
                </div>
              ) : undefined}
            >
              {activeConfigDir && getDesktopHost().capabilities.shell && (
                <Button size="base" variant="secondary" icon={<FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />} onClick={() => void openDataDirectory()}>
                  {t('settings.general.storageOpenDir')}
                </Button>
              )}
              <Button size="base" variant="link" onClick={() => useUIStore.getState().setPendingSettingsTab('data')}>
                {t('settings.general.storageOpenSettings')}
              </Button>
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      <ConfirmDialog
        open={promptSuggestionsConfirmOpen}
        onClose={() => {
          if (!promptSuggestionsSaving) setPromptSuggestionsConfirmOpen(false)
        }}
        onConfirm={() => void confirmPromptSuggestionsEnable()}
        title={t('settings.general.promptSuggestionsConfirmTitle')}
        body={(
          <div className="space-y-2">
            <p>{t('settings.general.promptSuggestionsConfirmHow')}</p>
            <p>{t('settings.general.promptSuggestionsConfirmTokenCost')}</p>
          </div>
        )}
        confirmLabel={t('settings.general.promptSuggestionsConfirmEnable')}
        cancelLabel={t('common.cancel')}
        confirmVariant="primary"
        loading={promptSuggestionsSaving}
      />
    </>
  )

  return (
    <div className="w-full min-w-0">
      {preferences}
      {workspace?.remote && (
        <div className="contents" ref={browserSection}>
          <RemoteBrowserSettings key={connection} />
        </div>
      )}
      {desktopSections}
    </div>
  )
}

function StorageNotice({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-[var(--radius-md)] bg-[var(--color-warning-container)] px-3 py-2 text-xs leading-[1.5] text-[var(--color-on-warning-container)]">
      {children}
    </div>
  )
}
