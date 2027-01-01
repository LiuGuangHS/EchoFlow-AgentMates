import { forwardRef, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { Brain, ChevronDown } from 'lucide-react'
import { settingsApi } from '@/api/settings'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { Badge } from '@/components/ui/Badge'
import { Button, type ButtonProps } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { Dropdown } from '@/components/ui/Dropdown'
import { PermissionModeSelector } from '@/components/controls/PermissionModeSelector'
import { PERMISSION_MODE_LABEL_KEYS } from '@/components/controls/permissionModeState'
import { ReasoningEffortPopover } from '@/components/controls/ReasoningEffortPopover'
import { SettingsGroup, SettingsRow, SettingsSection, SettingsSwitchRow } from '@/components/settings/SettingsSection'
import { useTranslation, type TranslationKey } from '@/i18n'
import { cx } from '@/lib/cx'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { canUseProviderSelection, resolveCatalogEffort } from '@/lib/runtimeSelection'
import { useProviderStore } from '@/stores/providerStore'
import { useSessionStore } from '@/stores/sessionStore'
import { PHONE_OUTPUT_STYLE_OPTIONS, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { ModelInfo, OutputStyleOption, OutputStyleSource, PermissionMode, ReasoningEffortLevel } from '@/types/settings'
import {
  catalogEfforts,
  hasPhoneProviderKey,
  hasProjectedCatalog,
  isAccountCatalog,
  suppressesModelEffort,
} from '../../../../src/shared/pairedProviderCatalog'
import { SettingsHelpTopic } from './SettingsHelpTopic'

const BUILT_IN_OUTPUT_STYLE_TRANSLATION_KEYS = {
  default: {
    label: 'settings.general.outputStyleBuiltin.default.label',
    description: 'settings.general.outputStyleBuiltin.default.description',
  },
  Explanatory: {
    label: 'settings.general.outputStyleBuiltin.explanatory.label',
    description: 'settings.general.outputStyleBuiltin.explanatory.description',
  },
  Learning: {
    label: 'settings.general.outputStyleBuiltin.learning.label',
    description: 'settings.general.outputStyleBuiltin.learning.description',
  },
} satisfies Record<string, { label: TranslationKey; description: TranslationKey }>

/**
 * The secondary button a `Dropdown` opens from: current value, then a chevron.
 * Forwards its ref and props because `Dropdown` clones its trigger to attach both.
 */
export const PickerButton = forwardRef<HTMLButtonElement, ButtonProps & { children: ReactNode }>(
  function PickerButton({ children, className, ...props }, ref) {
    return (
      <Button
        ref={ref}
        variant="secondary"
        size="base"
        className={cx('max-w-[min(240px,100%)] gap-2', className)}
        {...props}
      >
        <span className="min-w-0 truncate">{children}</span>
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
      </Button>
    )
  },
)

export function AgentPreferences({ children }: { children: ReactNode }) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  return (
    <SettingsSection
      title={t('h5Settings.agentPreferences')}
      description={workspace && !workspace.projectRoot ? t('h5Settings.agentPreferencesHint') : undefined}
    >
      <SettingsGroup>{children}</SettingsGroup>
    </SettingsSection>
  )
}

function outputStyleDirectory({ sessions, activeSessionId }: ReturnType<typeof useSessionStore.getState>) {
  const session = sessions.find(item => item.id === activeSessionId)
  const workDir = session?.workDir ?? session?.projectRoot
  return session?.workDirExists === false || !workDir?.trim() ? null : workDir
}

export function useSettingsConnection() {
  const [connection, reset] = useReducer((version: number) => version + 1, 0)
  useLayoutEffect(() => subscribeConnection(reset), [])
  return { connection, owner: connectionSignal() }
}

// The store returns void. If two reads settle together, both continuations can
// see the same list. The last completion identifies the connection that supplied it.
const styleOwners = new WeakMap<OutputStyleOption[], AbortSignal>()

function useOutputStylePicker(settings: ReturnType<typeof useSettingsStore.getState>, phone: boolean) {
  const { fetchOutputStyles, setOutputStyle, outputStyles, outputStyleWorkDir } = settings
  const owner = connectionSignal()
  const directory = useSessionStore(outputStyleDirectory)
  const workDir = phone ? null : directory
  const t = useTranslation()
  const addToast = useUIStore(state => state.addToast)

  // Both panels read one store slot. An older request can clear its loading flag
  // or replace the list after our request, even at the same path on another host.
  const target = useMemo(() => ({ owner, workDir }), [owner, workDir])
  const [loaded, setLoaded] = useState<{ target: typeof target; styles: OutputStyleOption[] }>()
  const finished = loaded?.target === target
  const ready = phone || (finished && outputStyleWorkDir === workDir
    && loaded.styles === outputStyles && styleOwners.get(outputStyles) === owner)
  useEffect(() => {
    if (ready) return
    let active = true
    void fetchOutputStyles(target.workDir).then(() => {
      if (target.owner.aborted) return
      const styles = useSettingsStore.getState().outputStyles
      styleOwners.set(styles, target.owner)
      if (active) setLoaded({ target, styles })
    }, () => {
      // The store exposes the load error. Keep the previous list unavailable.
    })
    return () => { active = false }
  }, [fetchOutputStyles, target, ready, finished])

  const isCurrent = () => !owner.aborted && (phone || outputStyleDirectory(useSessionStore.getState()) === workDir)
  const handleOutputStyleChange = async (value: string) => {
    const current = useSettingsStore.getState()
    if (!isCurrent() || !ready || current.outputStylesLoading) return
    if (!phone && (current.outputStyleWorkDir !== workDir || current.outputStyles !== outputStyles)) return
    try {
      await setOutputStyle(value, workDir)
      if (isCurrent()) addToast({ type: 'success', message: t('settings.general.outputStyleSaved') })
    } catch {
      // The store exposes outputStyleError below.
    }
  }

  return {
    outputStyleKey: workDir,
    outputStyles: ready ? outputStyles : [],
    outputStylesDisabled: settings.outputStylesLoading || !ready,
    outputStylePlaceholder: settings.outputStyleError ? t('common.error') : t('settings.general.outputStyleLoading'),
    handleOutputStyleChange,
  }
}

function OutputStyleRow({ detailed }: { detailed: boolean }) {
  const workspace = getPhoneWorkspace()
  const t = useTranslation()
  const settings = useSettingsStore()
  const { outputStyle, outputStyleScope, outputStyleError } = settings
  const errorId = useId()
  const {
    outputStyleKey, outputStyles: desktopOutputStyles, outputStylesDisabled,
    outputStylePlaceholder, handleOutputStyleChange,
  } = useOutputStylePicker(settings, !!workspace)
  const outputStyles = workspace ? PHONE_OUTPUT_STYLE_OPTIONS : desktopOutputStyles
  const outputStyleItems = outputStyles.map((style) => ({
    value: style.value,
    label: getOutputStyleLabel(style, t),
    description: `${getOutputStyleDescription(style, t)} · ${getOutputStyleSourceLabel(style.source, t)}`,
  }))
  const selectedOutputStyle =
    outputStyles.find((style) => style.value === outputStyle) ?? (workspace ? undefined : outputStyles[0])
  const selectedOutputStyleLabel = selectedOutputStyle
    ? getOutputStyleLabel(selectedOutputStyle, t)
    : outputStyle
  const selectedOutputStyleDescription = selectedOutputStyle
    ? getOutputStyleDescription(selectedOutputStyle, t)
    : ''
  const outputStyleScopeLabel = !workspace && outputStyleScope === 'localSettings'
    ? t('settings.general.outputStyleScopeLocal')
    : t('settings.general.outputStyleScopeUser')
  const outputStyleScopeHint = outputStyleScope === 'localSettings'
    ? t('settings.general.outputStyleScopeLocalHint')
    : t('settings.general.outputStyleScopeUserHint')

  return (
    <SettingsRow
      title={t(detailed ? 'settings.general.outputStyleSelectLabel' : 'settings.general.outputStyleTitle')}
      description={selectedOutputStyleDescription || t('settings.general.outputStyleDescription')}
      footer={(
        <div className="space-y-1.5 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm">{outputStyleScopeLabel}</Badge>
            {selectedOutputStyle && (
              <Badge size="sm">{getOutputStyleSourceLabel(selectedOutputStyle.source, t)}</Badge>
            )}
            {!workspace && <span className="min-w-0">{outputStyleScopeHint}</span>}
          </div>
          <p>{t('settings.general.outputStyleRestartHint')}</p>
          {outputStyleError && <p id={errorId} role="alert" className="text-[var(--color-error)]">
            {workspace ? t('publicAccess.genericError') : outputStyleError}
          </p>}
        </div>
      )}
    >
      <Dropdown<string>
        key={outputStyleKey}
        items={outputStyleItems}
        value={outputStyle}
        onChange={(value) => void handleOutputStyleChange(value)}
        label={t('settings.general.outputStyleSelectLabel')}
        className="max-w-full"
        width="min(360px, calc(100vw - 16px))"
        maxHeight={360}
        align="right"
        trigger={
          <PickerButton
            aria-label={t('settings.general.outputStyleSelectLabel')}
            aria-describedby={outputStyleError ? errorId : undefined}
            disabled={outputStylesDisabled}
          >
            {outputStylesDisabled && !workspace
              ? outputStylePlaceholder
              : selectedOutputStyleLabel}
          </PickerButton>
        }
      />
    </SettingsRow>
  )
}

// General and Runtime remount the row independently while the same host may
// still be acknowledging a change. Only the in-flight request is shared.
const pendingPermissions = new WeakMap<AbortSignal, Promise<boolean>>()

async function saveDefaultPermission(workspace: PhoneWorkspace | null, mode: PermissionMode, owner: AbortSignal) {
  try {
    if (!workspace) {
      await useSettingsStore.getState().setPermissionMode(mode)
      return useSettingsStore.getState().permissionMode === mode
    }
    // The desktop setter updates optimistically. Keep a phone's default at the
    // last acknowledged mode until this exact change has been confirmed.
    const reply = await settingsApi.setPermissionMode(mode)
    if (owner.aborted || workspace !== getPhoneWorkspace() || workspace.remote) return false
    if (reply?.ok !== true || reply.mode !== mode) return false
    useSettingsStore.setState({ permissionMode: mode })
    return true
  } catch {
    return false
  }
}

function DefaultPermissionRow({ detailed }: { detailed: boolean }) {
  const t = useTranslation()
  const owner = connectionSignal()
  const workspace = getPhoneWorkspace()
  const permissionMode = useSettingsStore(state => state.permissionMode)
  const [pending, setPending] = useState(() => workspace && pendingPermissions.get(owner))
  const [failed, setFailed] = useState(false)
  const errorId = useId()

  useEffect(() => {
    if (!pending) return
    void pending.then(saved => {
      if (owner.aborted || workspace !== getPhoneWorkspace()) return
      setFailed(!saved)
      setPending(null)
    })
  }, [pending, owner, workspace])

  function save(mode: PermissionMode) {
    if (owner.aborted || workspace !== getPhoneWorkspace() || pendingPermissions.has(owner)) return
    if (workspace?.remote || pending || mode === permissionMode) return
    const request = saveDefaultPermission(workspace, mode, owner)
    if (workspace) {
      pendingPermissions.set(owner, request)
      void request.then(() => pendingPermissions.delete(owner))
    }
    setFailed(false)
    setPending(request)
  }

  const title = t(detailed ? 'settings.general.defaultPermissionLabel' : 'settings.general.defaultPermissionTitle')
  return (
    <SettingsRow
      title={title}
      description={t('settings.general.defaultPermissionHint')}
      footer={failed && <p id={errorId} role="alert" className="text-xs text-[var(--color-error)]">{t('publicAccess.genericError')}</p>}
    >
      {workspace?.remote ? (
        <output tabIndex={-1} aria-label={title} className="flex items-center gap-2 text-sm">
          <span>{t(PERMISSION_MODE_LABEL_KEYS[permissionMode])}</span>
          <Badge size="sm">{t('settings.agents.readOnly')}</Badge>
        </output>
      ) : (
        <div role="group" aria-label={title} aria-describedby={failed ? errorId : undefined} className="min-w-0">
          <PermissionModeSelector
            value={permissionMode}
            disabled={!!pending}
            onChange={save}
            workDir={t('settings.general.defaultPermissionScope')}
            menuPlacement="bottom"
            menuAlign="right"
          />
        </div>
      )}
    </SettingsRow>
  )
}

function useEffortModel(current: ModelInfo | null, activeProviderName: string | null, models: ModelInfo[], catalogId?: string | null) {
  const activeId = useProviderStore(state => state.activeId)
  const provider = useProviderStore(({ providers }) => providers.find(item =>
    activeId ? item.id === activeId : item.name === activeProviderName,
  ))
  const hasLoadedProviders = useProviderStore(state => state.hasLoadedProviders)
  const pending = useSettingsStore(state => state.modelSelectionPending)
  const revision = useSettingsStore(state => state.modelCatalogRevision)
  if (pending || !current || suppressesModelEffort(provider, current.id)) return null
  if (provider && provider.editRevision !== revision) return null
  if (catalogId !== undefined && catalogId !== activeId) return null
  if (provider && activeProviderName && provider.name !== activeProviderName) return null
  if (getPhoneWorkspace()?.projectRoot && hasLoadedProviders) {
    if (!provider || !hasPhoneProviderKey(provider)) return null
  }

  // /models/current can outlive account access. Check the active list for
  // projected accounts and the saved mapping for older inline catalogs.
  const listed = models.find(model => model.id === current.id)
  if (provider && isAccountCatalog(provider)) {
    const available = hasProjectedCatalog(provider)
      ? !!listed
      : canUseProviderSelection({ providerId: provider.id, modelId: current.id }, provider)
    if (!available) return null
  }
  return current.supportedReasoningEfforts === undefined ? listed ?? current : current
}

function EffortRow() {
  const t = useTranslation()
  const owner = connectionSignal()
  const {
    activeProviderName, currentModel, availableModels, modelCatalogProviderId, modelCatalogRevision,
    pendingEffortLevel, effortLevel, setEffort,
  } = useSettingsStore()
  const model = useEffortModel(currentModel, activeProviderName, availableModels, modelCatalogProviderId)
  const latest = useRef<Promise<void>>()
  const effortLabels: Record<ReasoningEffortLevel, string> = {
    low: t('settings.general.effort.low'),
    medium: t('settings.general.effort.medium'),
    high: t('settings.general.effort.high'),
    xhigh: t('settings.general.effort.xhigh'),
    max: t('settings.general.effort.max'),
  }
  const effortOptions = model ? catalogEfforts(model.supportedReasoningEfforts) : []
  const selectedEffort = resolveCatalogEffort(effortOptions, model?.defaultReasoningEffort, pendingEffortLevel ?? effortLevel)

  async function saveEffort(level: ReasoningEffortLevel) {
    if (owner.aborted) return
    const save = modelCatalogProviderId === undefined && modelCatalogRevision === undefined
      ? setEffort(level)
      : setEffort(level, modelCatalogProviderId, modelCatalogRevision)
    latest.current = save
    await save
    if (!owner.aborted && latest.current === save && useSettingsStore.getState().effortLevel !== level) {
      useUIStore.getState().addToast({ type: 'error', message: t('publicAccess.genericError') })
    }
  }

  return (
    <SettingsRow
      title={t('settings.general.effortDefaultLabel')}
      description={currentModel
        ? t('settings.general.effortModelHint', { model: currentModel.name || currentModel.id })
        : t('settings.general.effortNoModelHint')}
    >
      <ReasoningEffortPopover
        options={effortOptions}
        value={selectedEffort ?? null}
        labels={effortLabels}
        ariaLabel={t('settings.general.effortDefaultLabel')}
        onChange={(level) => void saveEffort(level)}
      >
        <Button
          variant="secondary"
          size="base"
          disabled={!selectedEffort}
          aria-label={selectedEffort
            ? t('settings.general.effortSelectLabel', { level: effortLabels[selectedEffort] })
            : t('settings.general.effortUnavailable')}
          icon={<Brain size={14} strokeWidth={1.75} aria-hidden="true" />}
          iconPosition="start"
        >
          {selectedEffort ? effortLabels[selectedEffort] : t('settings.general.effortUnavailable')}
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" className="text-[var(--color-text-tertiary)]" />
        </Button>
      </ReasoningEffortPopover>
    </SettingsRow>
  )
}

type RuntimeBehaviorProps = { inline?: boolean; children?: ReactNode }

export function RuntimeBehaviorSettings(props: RuntimeBehaviorProps) {
  const { connection } = useSettingsConnection()
  // An open confirmation, a pending save and its feedback belong to the same host.
  return <RuntimeBehaviorControls key={connection} {...props} />
}

function RuntimeBehaviorControls({ inline = false, children }: RuntimeBehaviorProps) {
  const t = useTranslation()
  const owner = connectionSignal()
  const thinkingEnabled = useSettingsStore(state => state.thinkingEnabled)
  const setThinkingEnabled = useSettingsStore(state => state.setThinkingEnabled)
  const [saving, setSaving] = useState(false)

  async function saveThinking(enabled: boolean) {
    if (owner.aborted) return
    if (!getPhoneWorkspace()) return setThinkingEnabled(enabled)
    setSaving(true)
    await setThinkingEnabled(enabled)
    if (owner.aborted) return
    setSaving(false)
    if (useSettingsStore.getState().thinkingEnabled !== enabled) {
      useUIStore.getState().addToast({ type: 'error', message: t('publicAccess.genericError') })
    }
  }

  if (inline) return (
    <>
      <DefaultPermissionRow detailed={false} />
      <EffortRow />
      <SettingsSwitchRow
        title={t('settings.general.thinkingEnabled')}
        description={t('settings.general.thinkingDescription')}
        help={<SettingsHelpTopic topic="thinking" />}
        checked={thinkingEnabled}
        disabled={saving}
        onChange={enabled => void saveThinking(enabled)}
      />
      {children}
      <OutputStyleRow detailed={false} />
    </>
  )

  return (
    <>
      <SettingsSection title={t('settings.general.outputStyleTitle')} description={t('settings.general.outputStyleDescription')}>
        <SettingsGroup><OutputStyleRow detailed /></SettingsGroup>
      </SettingsSection>
      <SettingsSection title={t('settings.general.defaultPermissionTitle')} description={t('settings.general.defaultPermissionDescription')}>
        <SettingsGroup><DefaultPermissionRow detailed /></SettingsGroup>
      </SettingsSection>
      <SettingsSection title={t('settings.general.effortTitle')} description={t('settings.general.effortDescription')}>
        <SettingsGroup><EffortRow /></SettingsGroup>
      </SettingsSection>
      <SettingsSection title={t('settings.general.thinkingTitle')} description={t('settings.general.thinkingDescription')}>
        <div data-setting-title={t('settings.general.thinkingEnabled')}>
          <Checkbox
            label={t('settings.general.thinkingEnabled')}
            description={t('settings.general.thinkingHint')}
            checked={thinkingEnabled}
            disabled={saving}
            onChange={event => void saveThinking(event.target.checked)}
            containerClassName="rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-4 py-3 hover:border-[var(--color-border-focus)] transition-colors"
          />
        </div>
      </SettingsSection>
    </>
  )
}

function getBuiltInOutputStyleTranslationKeys(style: { value: string; source: OutputStyleSource }) {
  if (style.source !== 'built-in') return null
  return BUILT_IN_OUTPUT_STYLE_TRANSLATION_KEYS[style.value as keyof typeof BUILT_IN_OUTPUT_STYLE_TRANSLATION_KEYS] ?? null
}

function getOutputStyleLabel(style: { value: string; label: string; source: OutputStyleSource }, t: (key: TranslationKey) => string) {
  const keys = getBuiltInOutputStyleTranslationKeys(style)
  return keys ? t(keys.label) : style.label
}

function getOutputStyleDescription(style: { value: string; description: string; source: OutputStyleSource }, t: (key: TranslationKey) => string) {
  const keys = getBuiltInOutputStyleTranslationKeys(style)
  return keys ? t(keys.description) : style.description
}

function getOutputStyleSourceLabel(source: OutputStyleSource, t: (key: TranslationKey) => string) {
  switch (source) {
    case 'built-in': return t('settings.general.outputStyleSourceBuiltIn')
    case 'userSettings': return t('settings.general.outputStyleSourceUser')
    case 'projectSettings': return t('settings.general.outputStyleSourceProject')
    case 'localSettings': return t('settings.general.outputStyleSourceLocal')
    case 'policySettings': return t('settings.general.outputStyleSourcePolicy')
    case 'plugin': return t('settings.general.outputStyleSourcePlugin')
  }
}
