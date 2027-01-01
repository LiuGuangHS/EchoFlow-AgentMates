import type { AgentProfile } from '@/types/session'
import { AgentProfileControl, type AgentProfileControlHandle } from '@/components/chat/AgentProfileControl'
import { isLeanSlashCommand, isUnsupportedLeanSlashInput } from '@/lib/agentProfile'
import { isComposerReferenceVisible, isComposerSlashCommandVisible } from '@/lib/composerCapabilityVisibility'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useDismissable } from '@/hooks/useDismissable'
import { ArrowUp, Cpu, Feather, ShieldCheck } from 'lucide-react'
import { NewSessionHeading, NewSessionStarter } from '@/components/layout/NewSessionStarter'
import { phoneProjectWorkDir } from '@/components/chat/PhoneProjectPicker'
import { DirectoryPicker } from '@/components/composite/DirectoryPicker'
import { getPhoneWorkspace, watchPhoneFirstSend, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { wsManager } from '@/api/websocket'
import { connectionSignal } from '@/api/connectionLifetime'
import type { CreateSessionRepositoryOptions } from '@/api/sessions'
import { canUsePhoneDraftProvider } from '@/lib/providerModels'
import { isProtectedProvider } from '../../../src/shared/pairedProviderCatalog'
import { projectTitle } from '@/components/layout/sidebarTaskGroups'
import { resolveProjectDisplayName } from '../stores/projectDisplayNameStore'
import { Button } from '@/components/ui/Button'
import { ApiError, rawRecordDiagnosticEvent } from '../api/client'
import { agentsApi } from '../api/agents'
import { providersApi } from '../api/providers'
import { getBundledPresetReasoningProviderKind } from '../config/providerPresets'
import { skillsApi } from '../api/skills'
import { useTranslation } from '../i18n'
import { useSessionStore } from '../stores/sessionStore'
import { commitFirstDraft, isAccountRuntimeConfirmed, useChatStore, waitForAccountRuntime } from '../stores/chatStore'
import { usePluginStore } from '../stores/pluginStore'
import { useProviderStore } from '../stores/providerStore'
import { draftRuntimeKey, useSessionRuntimeStore } from '../stores/sessionRuntimeStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { SETTINGS_TAB_ID, useTabStore } from '../stores/tabStore'
import { RepositoryLaunchControls, type RepositoryLaunchControlsHandle } from '@/components/chat/RepositoryLaunchControls'
import { PermissionModeSelector, type PermissionModeSelectorHandle } from '../components/controls/PermissionModeSelector'
import { PERMISSION_MODE_LABEL_KEYS } from '../components/controls/permissionModeState'
import { ModelSelector, type ModelSelectorHandle } from '../components/controls/ModelSelector'
import { AttachmentGallery, useAttachmentEditorFocus } from '../components/chat/AttachmentGallery'
import { ComposerDropOverlay } from '../components/chat/ComposerDropOverlay'
import { ComposerReferenceMenu, type ComposerReferenceMenuHandle } from '@/components/chat/ComposerReferenceMenu'
import { ComposerReferenceDetail } from '@/components/chat/ComposerReferenceDetail'
import { composerReferencesApi, mentionProviderId } from '@/api/composerReferences'
import { useCapabilityCatalogStore } from '@/stores/capabilityCatalogStore'
import type { ComposerReferenceCandidate } from '@/types/composerReference'
import { LocalSlashCommandPanel, type LocalSlashCommandName } from '../components/chat/LocalSlashCommandPanel'
import {
  getSlashCommandOptionId,
  SlashCommandMenu,
} from '../components/chat/SlashCommandMenu'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { GROK_OFFICIAL_PROVIDER_ID } from '../constants/grokOfficialProvider'
import {
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  buildDeepSeekAccountProvider,
} from '../constants/deepseekAccountProvider'
import { CLAUDE_OFFICIAL_PROVIDER_ID, OPENAI_OFFICIAL_PROVIDER_ID } from '../constants/openaiOfficialProvider'
import { isDesktopRuntime } from '../lib/desktopRuntime'
import { getSessionBrowsablePath } from '../lib/sessionWorkspace'
import {
  bindProviderSelection,
  canUseProviderSelection,
  getProviderIntent,
  matchesProviderIntent,
  normalizeRuntimeSelection,
  pinDraftProvider,
  resolveActiveProviderRuntimeSelection,
  resolveDefaultRuntimeSelection,
} from '../lib/runtimeSelection'
import { composerMessageAttachments, getDataTransferFiles, type ComposerAttachment } from '../lib/composerAttachments'
import { useComposerFiles } from '../components/chat/useComposerFileDrop'
import { shouldSubmitOnEnter } from '../components/chat/sendShortcut'
import { MentionComposer, type MentionComposerHandle } from '../components/chat/MentionComposer'
import {
  composerReferenceToMention,
  findMentionRanges,
  getSessionReferences,
  insertMentionIntoText,
  type ComposerMention,
  type NewComposerMention,
} from '../lib/composerMentions'
import {
  appendAgentSlashCommands,
  buildAgentSlashCommands,
  getLocalizedFallbackCommands,
  filterSlashCommands,
  findSlashToken,
  groupSlashCommands,
  insertSlashTrigger,
  mergeSlashCommands,
  replaceSlashCommand,
  resolveSlashUiAction,
} from '../components/chat/composerUtils'
import { ComposerTools } from '@/components/chat/ComposerTools'
import type { MobileComposerSetting } from '@/components/chat/MobileComposerSheet'
import { insertCapabilityCommand } from '@/components/chat/capabilityMenuModel'
import { useCapabilityMenu, useComposerToolFocus } from '@/components/chat/useCapabilityMenu'
import { useComposerExpertise } from '@/components/expertise/useComposerExpertise'
import { AgentProfileChip } from '@/components/chat/AgentProfileChip'
import { AgentTeamChip } from '@/components/chat/AgentTeamChip'
import { ComputerUseEnableDialog } from '@/components/computer-use/ComputerUseEnableDialog'
import { AgentTeamsCostDialog } from '@/components/agentTeams/AgentTeamsCostDialog'
import { withAgentTeamRequest } from '@/lib/agentTeamRequest'
import { checkUserMessageBudget, userMessageFrame } from '@/lib/userMessageBudget'
import { recordRecentSkills } from '@/lib/recentSkills'
import type { UIAttachment } from '../types/chat'
import type { SavedProvider } from '../types/provider'
import type { RuntimeSelection } from '../types/runtime'
import type { PermissionMode } from '../types/settings'
import type { SlashCommandOption } from '../components/chat/composerUtils'
import { useComposerDictation } from '@/features/voiceInput/useComposerDictation'
import { DraftActionButton } from '@/components/chat/DraftActionButton'
import { useComposerDraftActions } from '@/components/chat/useComposerDraftActions'
import { useComposerText } from '@/components/chat/useComposerText'
import { useDraftSessionCreation } from '@/components/chat/useDraftSessionCreation'
import { VoiceInputButton } from '@/features/voiceInput/VoiceInputButton'
import { VoiceRecordingBar } from '@/features/voiceInput/VoiceRecordingBar'

type Attachment = ComposerAttachment
type DraftAccount = { providerId: string, modelId: string, binding: string }
type DraftSession = { sessionId: string, ownedDraft: boolean, account?: DraftAccount }
type PhoneFirstSend = {
  controller: AbortController
  draft: PhoneWorkspace['newDraft']
  pending?: ReturnType<PhoneWorkspace['getPendingFirstDraft']>
  content: string
  durable: boolean
  tabId: string | null
  background?: boolean
  sessionId?: string
  runtimeRequestId?: string
  releaseDraft?: () => void
  repository?: CreateSessionRepositoryOptions
  keepDraft?: boolean
  result?: 'ready' | 'canceled' | 'storage'
}

type Translate = ReturnType<typeof useTranslation>

function isModelLoading({ isLoading, isActivating }: ReturnType<typeof useProviderStore.getState>) {
  return isLoading || isActivating
}

// A default or restored choice may not have an owner yet. Pin it before
// auth and creation can refresh the provider list or reuse a provider ID.
function bindDraftAccount(selection: RuntimeSelection | null, providers: SavedProvider[]): DraftAccount | undefined {
  if (!selection?.providerId) return
  let intent = getProviderIntent(selection)
  if (!intent || intent === 'restored' || intent === 'protected' || (typeof intent === 'object' && !intent.binding)) {
    const provider = providers.find(item => item.id === selection.providerId)
    if (!provider || !matchesProviderIntent(selection, provider)) return
    intent = bindProviderSelection(selection, provider)
    pinDraftProvider(selection, provider)
  }
  if (typeof intent === 'object' && intent.binding) {
    return { providerId: selection.providerId, modelId: selection.modelId, binding: intent.binding }
  }
}

function matchesDraftAccount(sessionId: string, account: DraftAccount) {
  const current = useSessionRuntimeStore.getState().selections[sessionId]
  const intent = current && getProviderIntent(current)
  return current?.providerId === account.providerId && current.modelId === account.modelId &&
    typeof intent === 'object' && intent.binding === account.binding
}

function toUIAttachment(attachment: Attachment): UIAttachment {
  return {
    type: attachment.type,
    name: attachment.name,
    path: attachment.path,
    data: attachment.data,
    mimeType: attachment.mimeType,
    isDirectory: attachment.isDirectory,
    lineStart: attachment.lineStart,
    lineEnd: attachment.lineEnd,
    diffSide: attachment.diffSide,
    hunkId: attachment.hunkId,
    note: attachment.note,
    referenceKind: attachment.referenceKind,
    quote: attachment.quote,
  }
}

function getApiErrorCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null
  const body = error.body
  if (!body || typeof body !== 'object' || !('error' in body)) return null
  return typeof body.error === 'string' ? body.error : null
}

function resolveCreateSessionErrorMessage(error: unknown, t: Translate): string {
  const code = getApiErrorCode(error)
  switch (code) {
    case 'WORKDIR_MISSING':
    case 'WORKDIR_NOT_DIRECTORY':
      return t('empty.createError.workdirMissing')
    case 'REPOSITORY_NOT_GIT':
      return t('empty.createError.notGit')
    case 'REPOSITORY_BRANCH_NOT_FOUND':
      return t('empty.createError.branchNotFound')
    case 'REPOSITORY_DIRTY_WORKTREE':
      return t('empty.createError.dirtyWorktree')
    case 'REPOSITORY_BRANCH_CHECKED_OUT':
      return t('empty.createError.branchCheckedOut')
    case 'REPOSITORY_WORKTREE_CREATE_FAILED':
      return t('empty.createError.worktreeCreateFailed', {
        detail: error instanceof Error ? error.message : t('empty.failedToCreate'),
      })
    case 'REPOSITORY_SWITCH_FAILED':
      return t('empty.createError.switchFailed', {
        detail: error instanceof Error ? error.message : t('empty.failedToCreate'),
      })
    case 'REPOSITORY_CONTEXT_ERROR':
      return t('empty.createError.contextFailed')
    default:
      return error instanceof Error ? error.message : t('empty.failedToCreate')
  }
}

/** The provider name the model picker shows; `null` is Claude Official. */
function resolveProviderName(providerId: string | null, providers: SavedProvider[], t: Translate): string {
  switch (providerId) {
    case null:
    case CLAUDE_OFFICIAL_PROVIDER_ID:
      return t('settings.providers.officialName')
    case OPENAI_OFFICIAL_PROVIDER_ID:
      return t('settings.providers.openaiOfficialName')
    case GROK_OFFICIAL_PROVIDER_ID:
      return t('settings.providers.grokOfficialName')
    case DEEPSEEK_ACCOUNT_PROVIDER_ID:
      return t('settings.providers.deepseekAccountName')
    default:
      return providers.find((provider) => provider.id === providerId)?.name ?? providerId
  }
}

const EMPTY_COMPOSER_REFERENCES: ComposerReferenceCandidate[] = []

function reportDraftWorkspaceStaleRequest() {
  void rawRecordDiagnosticEvent({
    type: 'draft_workspace_request_stale',
    severity: 'warn',
    summary: 'A draft workspace request became stale before it could be consumed.',
  })
}

type EmptySessionProps = {
  /** The folder the task starts in; the phone's new-task sheet suggests one. */
  initialWorkDir?: string
  /** Fixed for the lifetime of a retained Android composer. An empty path is a valid origin. */
  draftOrigin?: string
  visible?: boolean
  /**
   * Set when this composer is the desktop's retained new-session draft. It
   * then reports whether it holds unsent content, keeps the draft's project
   * current, and follows `initialWorkDir` when an empty draft is moved.
   */
  draftRevision?: number
}

export function EmptySession({ initialWorkDir: requestedWorkDir, visible = true, draftRevision, draftOrigin }: EmptySessionProps = {}) {
  // A retained composer belongs to the host on which it was opened.
  const [workspace] = useState(getPhoneWorkspace)
  const projectRoot = workspace?.projectRoot
  const [restored] = useState(() => {
    if (!workspace || workspace.draftSessionId || draftRevision === undefined) return
    const project = draftOrigin ?? requestedWorkDir
    if (project === undefined) return workspace.newDraft
    // An inactive draft at the default path is only reopened by explicit navigation.
    const saved = workspace.getProjectDraft(project)
    return saved === workspace.newDraft ? saved : undefined
  })
  const seed = restored?.workDir ?? requestedWorkDir ?? ''
  const initialWorkDir = projectRoot ? phoneProjectWorkDir(projectRoot, seed) : seed
  const [origin] = useState(draftOrigin ?? restored?.origin ?? initialWorkDir)
  const savedDraft = useRef(restored)
  const t = useTranslation()
  const leanModeEnabled = useSettingsStore((state) => state.leanModeEnabled)
  const [selectedAgentProfile, setAgentProfile] = useState<AgentProfile>('standard')
  const launchAgentTypeRef = useRef<string | null>(null)
  const [hasExpertLaunch, setHasExpertLaunch] = useState(false)
  const agentProfile = leanModeEnabled ? selectedAgentProfile : 'standard'
  useEffect(() => {
    if (!leanModeEnabled || hasExpertLaunch) setAgentProfile('standard')
  }, [leanModeEnabled, hasExpertLaunch])
  const isLean = agentProfile === 'lean' && !hasExpertLaunch
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const { input, selectedCommand: picked, setInput } = useComposerText(restored)
  const pendingSceneDraft = useUIStore(state => state.pendingSceneDraft)
  const consumedSceneNonceRef = useRef<string | null>(null)
  const [mentions, setMentions] = useState<ComposerMention[]>(restored?.mentions ?? [])
  const [referenceDetail, setReferenceDetail] = useState<ComposerMention | null>(null)
  const [referenceOptionId, setReferenceOptionId] = useState<string | undefined>()
  const [referenceState, setReferenceState] = useState<{ context: string, items: ComposerReferenceCandidate[], loading: boolean, error: boolean } | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [workDir, setWorkDir] = useState(initialWorkDir)
  const [projectKey, setProjectKey] = useState(initialWorkDir)
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null)
  const [branchAutomatic, setBranchAutomatic] = useState(false)
  const [useWorktree, setUseWorktree] = useState(false)
  // Same rule as picking a folder: hold Send until its repository is read.
  const [repositoryReady, setRepositoryLaunchReady] = useState(!initialWorkDir)
  const repositoryLaunchReady = !!projectRoot || repositoryReady
  const applyWorkDir = (nextWorkDir: string) => {
    if (picked && nextWorkDir !== workDir) setInput(input, null)
    setWorkDir(nextWorkDir)
    setProjectKey(nextWorkDir)
    setSelectedBranch(null)
    setUseWorktree(false)
    setRepositoryLaunchReady(!nextWorkDir)
  }
  // "New session" moves an empty retained draft to another project by changing
  // its seed. Follow it in place: a remount would drop the mode and permission
  // picked here. Our own folder picks write the same value back, a no-op.
  const [followedWorkDir, setFollowedWorkDir] = useState(initialWorkDir)
  if (draftRevision !== undefined && followedWorkDir !== initialWorkDir) {
    setFollowedWorkDir(initialWorkDir)
    if (initialWorkDir !== workDir) applyWorkDir(initialWorkDir)
  }
  const [attachments, setAttachments] = useState<Attachment[]>(restored?.attachments ?? [])
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  // Bumped when the + menu installs a skill, so the mention list reloads.
  const [referencesVersion, setReferencesVersion] = useState(0)
  const [slashMenuOpen, setSlashMenuOpen] = useState(false)
  const [fileSearchOpen, setFileSearchOpen] = useState(false)
  const [localSlashPanel, setLocalSlashPanel] = useState<LocalSlashCommandName | null>(null)
  const [atFilter, setAtFilter] = useState('')
  const [atCursorPos, setAtCursorPos] = useState(-1)
  const [slashFilter, setSlashFilter] = useState('')
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  const [slashCommands, setSlashCommands] = useState<SlashCommandOption[]>([])
  const [slashCommandsCwd, setSlashCommandsCwd] = useState<string | null>(null)
  const [agentSlashCommands, setAgentSlashCommands] = useState<SlashCommandOption[]>([])
  const composerRef = useRef<MentionComposerHandle>(null)
  const focusAfterTool = useComposerToolFocus(plusMenuOpen, composerRef)
  const panelRef = useRef<HTMLDivElement>(null)
  const {
    isDragActive, dragHandlers, fileInputRef, pickerKey, handleFileSelect,
    openPicker, readFiles, invalidateFiles, onTextEdit, readingFiles, isReadingFiles,
  } = useComposerFiles({
    panelRef,
    owner: visible ? draftRevision : null,
    project: workDir,
    disabled: !visible || isSubmitting || getPhoneWorkspace() !== workspace,
    attachments,
    setAttachments,
    onClose: () => setPlusMenuOpen(false),
  })
  const replaceComposerInput = useCallback((text: string, pills: ComposerMention[]) => {
    invalidateFiles()
    setInput(text, null)
    setMentions(pills)
  }, [invalidateFiles, setInput])
  useEffect(() => {
    if (!pendingSceneDraft || consumedSceneNonceRef.current === pendingSceneDraft.nonce) return
    consumedSceneNonceRef.current = pendingSceneDraft.nonce
    replaceComposerInput(pendingSceneDraft.text, [])
    setAttachments([])
    useUIStore.getState().clearPendingSceneDraft(pendingSceneDraft.nonce)
    composerRef.current?.focus()
  }, [pendingSceneDraft, replaceComposerInput])
  const materializingRef = useRef<{
    revision: number | undefined
    promise: Promise<DraftSession | null>
  } | null>(null)
  const workspaceRequestInFlightRef = useRef(new Set<number>())
  const runSubmittingRef = useRef(false)
  const phoneFirstSendRef = useRef<PhoneFirstSend | null>(null)
  // Run owns the click snapshot through creation. After connecting, editing
  // this composer or leaving the page cancels the pending first handshake.
  useEffect(() => () => {
    const firstSend = phoneFirstSendRef.current
    if (!firstSend?.sessionId || firstSend.background) return
    if (firstSend.durable) firstSend.keepDraft = true
    firstSend.controller.abort()
  }, [input, mentions, attachments, picked])
  const draftComposerRef = useRef<{
    input: string
    attachments: Attachment[]
    mentions: ComposerMention[]
    agentTeam?: boolean
    selectedCommand?: typeof picked
  }>({
    input, attachments, mentions,
  })
  const workspaceRequestAttemptRef = useRef(new Map<number, number>())
  const [materializationAttempt, setMaterializationAttempt] = useState(0)
  const composerContainerRef = useRef<HTMLDivElement>(null)
  const focusAfterRemoval = useAttachmentEditorFocus(composerRef, composerContainerRef, visible && !isSubmitting, draftRevision)
  const modelSelectorRef = useRef<ModelSelectorHandle>(null)
  const permissionSelectorRef = useRef<PermissionModeSelectorHandle>(null)
  const agentProfileRef = useRef<AgentProfileControlHandle>(null)
  const repositoryLaunchRef = useRef<RepositoryLaunchControlsHandle>(null)
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const fileSearchRef = useRef<ComposerReferenceMenuHandle>(null)
  const slashItemRefs = useRef<(HTMLElement | null)[]>([])
  const slashMenuId = useId()
  const referenceMenuId = useId()
  const { createSession, creationDialog } = useDraftSessionCreation(visible ? draftRevision ?? null : null)
  const sendMessage = useChatStore((state) => state.sendMessage)
  const connectToSession = useChatStore((state) => state.connectToSession)
  const setActiveView = useUIStore((state) => state.setActiveView)
  const addToast = useUIStore((state) => state.addToast)
  const draftWorkspaceRequest = useUIStore((state) => state.draftWorkspaceRequest)
  const currentModel = useSettingsStore((state) => state.currentModel)
  const activeProviderName = useSettingsStore((state) => state.activeProviderName)
  const effortLevel = useSettingsStore((state) => state.effortLevel)
  const chatSendBehavior = useSettingsStore((state) => state.chatSendBehavior)
  const defaultPermissionMode = useSettingsStore((state) => state.permissionMode)
  const providers = useProviderStore((state) => state.providers)
  const activeProviderId = useProviderStore((state) => state.activeId)
  const hasLoadedProviders = useProviderStore((state) => state.hasLoadedProviders)
  const loadingModel = useProviderStore(isModelLoading)
  const providerReadFailed = useProviderStore(state => !!state.error)
  // The draft follows the default from Settings until a mode is picked in this
  // draft. It stays mounted while Settings is open, so a copy taken at mount
  // would launch the next session in a mode the user had already turned off.
  const [pickedPermissionMode, setDraftPermissionMode] = useState<PermissionMode | null>(null)
  const draftPermissionMode = pickedPermissionMode ?? defaultPermissionMode
  const lastPluginReloadSummary = usePluginStore((state) => state.lastReloadSummary)
  const runtimeKey = draftRuntimeKey(workspace && draftRevision !== undefined ? origin : undefined)
  const draftRuntimeSelection = useSessionRuntimeStore((state) => state.selections[runtimeKey])
  const referenceProviderId = mentionProviderId(draftRuntimeSelection)
  const referenceContext = `${workDir}\0${referenceProviderId ?? ''}\0${agentProfile}`
  const referenceCurrent = referenceState?.context === referenceContext ? referenceState : null
  const composerReferences = useMemo(() => (referenceCurrent?.items ?? EMPTY_COMPOSER_REFERENCES).filter(reference => isComposerReferenceVisible(reference) && (!isLean || reference.kind === 'skill')), [referenceCurrent?.items, isLean])
  useEffect(() => {
    let active = true
    setReferenceState({ context: referenceContext, items: [], loading: true, error: false })
    void composerReferencesApi.list(workDir || undefined, referenceProviderId, isLean ? 'lean' : undefined).then(data => {
      useCapabilityCatalogStore.getState().remember([...data.plugins, ...data.skills])
      if (active) setReferenceState({ context: referenceContext, items: [...data.plugins, ...data.skills], loading: false, error: false })
    }).catch(() => {
      if (active) setReferenceState({ context: referenceContext, items: [], loading: false, error: true })
    })
    return () => { active = false }
  }, [referenceContext, workDir, referenceProviderId, isLean, lastPluginReloadSummary, slashMenuOpen, fileSearchOpen, plusMenuOpen, referencesVersion])
  useEffect(() => {
    setReferenceDetail(null)
    setReferenceOptionId(undefined)
    setFileSearchOpen(false)
    setSlashMenuOpen(false)
  }, [workDir])

  const requestedSelection = useMemo(() => draftRuntimeSelection ?? resolveDefaultRuntimeSelection(
    activeProviderId, activeProviderName, providers, currentModel?.id,
  ), [draftRuntimeSelection, activeProviderId, activeProviderName, providers, currentModel?.id])
  const needsModelChoice = !!workspace && (!hasLoadedProviders ||
    !canUsePhoneDraftProvider(requestedSelection.providerId, providers, !!projectRoot))
  const requestedProvider = providers.find(item => item.id === requestedSelection.providerId)
  const intent = getProviderIntent(requestedSelection)
  const unavailable = requestedProvider
    ? !canUseProviderSelection(requestedSelection, requestedProvider)
    : typeof intent === 'object' || intent === 'protected' || intent === 'rejected'
  // A failed default read leaves the main slot visible even when the saved
  // model is different. A deliberate picker choice can still use the account.
  const unconfirmedDefault = !draftRuntimeSelection && providerReadFailed && requestedProvider && isProtectedProvider(requestedProvider)
  // Opening a disabled picker immediately dismisses its panel. Validate the
  // route before either Run or a workspace command starts session creation.
  const openModelPickerIfNeeded = useCallback(() => {
    if (isModelLoading(useProviderStore.getState())) return true
    if (!needsModelChoice && !unavailable && !unconfirmedDefault) return false
    if (unavailable || unconfirmedDefault) {
      const retired = unavailable && requestedProvider && matchesProviderIntent(requestedSelection, requestedProvider)
      addToast({ type: 'warning', message: t(retired ? 'echoflowsihub.modelUnavailable' : 'delegation.unavailable') })
    }
    modelSelectorRef.current?.open()
    return true
  }, [addToast, needsModelChoice, unavailable, unconfirmedDefault, requestedProvider, requestedSelection, t])
  const draftModelLabel = loadingModel ? t('common.loading') : needsModelChoice
    ? t('model.selectModel')
    : draftRuntimeSelection?.modelId ?? currentModel?.name ?? currentModel?.id
  const isMobileComposer = (useMobileViewport() && !isDesktopRuntime()) || !!workspace
  const expertise = useComposerExpertise({
    enabled: !workspace && !isLean,
    draftRevision,
    project: projectKey,
    projectPending: !repositoryLaunchReady,
    disabled: isSubmitting || !repositoryLaunchReady,
    compact: isMobileComposer,
  })
  const selection = expertise.selection
  const turnExpertise = selection?.ids.length ? selection : undefined
  // Picking the Agent mode is a row of the "+" menu (the phone's "+" sheet opens
  // its own sheet from a row); the toolbar only marks a lean draft.
  const changeAgentProfile = (profile: AgentProfile) => {
    if (profile === agentProfile) return
    setAgentProfile(profile)
    if (profile === 'lean' && draftPermissionMode === 'plan') {
      setDraftPermissionMode('default')
      addToast({ type: 'info', message: t('agentProfile.planReset') })
    }
  }
  const dictation = useComposerDictation({
    composerRef,
    draft: input,
    blocked: isSubmitting || !visible,
    contextKey: visible ? 'empty-session' : null,
    // Called from an effect, after this render has declared `handleSubmit`.
    onSubmit: () => { void handleSubmit() },
  })
  // While dictating, the toolbar's controls stay mounted but hidden, and the
  // recording bar takes their row.
  const dictationLive = dictation.phase !== 'idle'
  const draftActions = useComposerDraftActions({
    editor: composerRef, text: input, mentions,
    sessionId: null, project: workDir, page: draftRevision,
    selection: requestedSelection,
    blocked: !visible || isSubmitting || dictationLive || loadingModel || unavailable || !!unconfirmedDefault,
    menuOpen: fileSearchOpen || slashMenuOpen || plusMenuOpen,
    update: replaceComposerInput,
  })

  const pendingExpertLaunch = useUIStore(state => state.pendingExpertLaunch)
  useEffect(() => {
    if (!pendingExpertLaunch) return
    const { prompt, agentType } = pendingExpertLaunch
    launchAgentTypeRef.current = agentType
    setHasExpertLaunch(true)
    setAgentProfile('standard')
    replaceComposerInput(prompt, [])
    setAttachments([])
    setSlashMenuOpen(false)
    composerRef.current?.replaceContent(prompt, [], 'end')
    useUIStore.getState().clearExpertLaunch()
  }, [pendingExpertLaunch, replaceComposerInput])

  useEffect(() => {
    if (visible) return
    launchAgentTypeRef.current = null
    setHasExpertLaunch(false)
  }, [visible])
  useEffect(() => () => {
    launchAgentTypeRef.current = null
  }, [])

  useEffect(() => {
    if (visible) composerRef.current?.focus()
    else {
      setPlusMenuOpen(false)
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setReferenceDetail(null)
      setLocalSlashPanel(null)
    }
  }, [visible])

  useDismissable({
    open: slashMenuOpen,
    refs: [slashMenuRef, composerContainerRef],
    onDismiss: () => setSlashMenuOpen(false),
  })

  useDismissable({
    open: !!localSlashPanel,
    refs: [slashMenuRef, composerContainerRef],
    onDismiss: () => setLocalSlashPanel(null),
  })

  useDismissable({
    open: fileSearchOpen,
    refs: [composerContainerRef],
    onDismiss: () => setFileSearchOpen(false),
    // See ChatInput: this menu is found by id, and its absence used to mean
    // "ignore the press".
    isExempt: (target) => {
      const menu = document.getElementById(referenceMenuId)
      if (!menu) return true
      return target instanceof Node && menu.contains(target)
    },
  })

  const phoneLean = !!workspace && isLean
  useEffect(() => {
    let cancelled = false
    const cwd = workDir || undefined
    const request = workspace
      ? skillsApi.commands(cwd, phoneLean).then(result => result.commands)
      : skillsApi.list(cwd).then(({ skills }) => skills
          .filter(skill => skill.userInvocable)
          .map((skill): SlashCommandOption => ({
            name: skill.name,
            description: skill.description,
            kind: 'skill',
            ...(skill.source === 'user' || skill.source === 'project' || skill.source === 'plugin'
              ? { source: skill.source }
              : {}),
            ...(skill.leanCompatible === false ? { leanCompatible: false } : {}),
          })))
    request
      .then(commands => {
        if (cancelled) return
        setSlashCommandsCwd(workDir)
        setSlashCommands(commands)
      })
      .catch(() => {
        if (!cancelled) {
          setSlashCommands([])
        }
      })

    return () => {
      cancelled = true
    }
  }, [workDir, lastPluginReloadSummary, workspace, phoneLean])

  useEffect(() => {
    let cancelled = false
    const cwd = workDir || undefined

    agentsApi.list(cwd)
      .then(({ activeAgents }) => {
        if (cancelled) return
        setAgentSlashCommands(buildAgentSlashCommands(activeAgents))
      })
      .catch(() => {
        if (!cancelled) {
          setAgentSlashCommands([])
        }
      })

    return () => {
      cancelled = true
    }
  }, [workDir, lastPluginReloadSummary])

  // A lean draft's skills and mention list come from the server already filtered
  // for lean, `.claude/commands/*.md` among them (as skills). A name on them is
  // available even when a desktop built-in row shares it, which is what ChatInput
  // trusts in a lean session: `/review` runs the project's own command there.
  // The mention list is fetched again whenever a menu opens or closes and is empty
  // while that runs; a send or a menu filter landing in it must not forget what
  // the server just listed. A new project, provider or mode drops the names.
  const referenceNamesRef = useRef<string[]>([])
  const referenceNames = useMemo(() => {
    const names = composerReferences.map(reference => (reference.kind === 'plugin' ? reference.id : reference.name))
    if (names.length === 0 && referenceCurrent?.loading) return referenceNamesRef.current
    referenceNamesRef.current = names
    return names
  }, [composerReferences, referenceCurrent?.loading])
  const listedLeanNames = useMemo(() => new Set([
    ...(slashCommandsCwd === workDir ? slashCommands : []).filter(command => command.leanCompatible !== false).map(command => command.name),
    ...referenceNames,
  ]), [slashCommands, slashCommandsCwd, workDir, referenceNames])

  const allSlashCommands = useMemo(() => {
    const commands = appendAgentSlashCommands(mergeSlashCommands(slashCommandsCwd === workDir ? slashCommands : [], getLocalizedFallbackCommands(t)), agentSlashCommands)
    const names = new Set(commands.map(command => command.name.toLowerCase()))
    for (const reference of composerReferences) {
      const name = reference.kind === 'plugin' ? reference.id : reference.name
      if (names.has(name.toLowerCase())) continue
      names.add(name.toLowerCase())
      commands.push({ name, description: reference.description, kind: reference.kind })
    }
    return commands.filter(command =>
      isComposerSlashCommandVisible(command) &&
      (!isLean || isLeanSlashCommand(command, listedLeanNames)) &&
      (!workspace || resolveSlashUiAction(command.name, workspace, 'draft')?.type !== 'unavailable'),
    )
  }, [agentSlashCommands, slashCommands, slashCommandsCwd, workDir, composerReferences, listedLeanNames, isLean, workspace, t])

  const handleWorkDirChange = (newWorkDir: string) => {
    applyWorkDir(newWorkDir)
    // Keep the seed current for another Cmd+N while no server tab is active.
    // Only the draft's own composer may move it.
    if (draftRevision !== undefined) {
      useUIStore.setState(state => state.newSessionDraft?.revision === draftRevision
        ? { newSessionDraft: { ...state.newSessionDraft, workDir: newWorkDir } }
        : state)
    }
  }

  const filteredCommandGroups = useMemo(() => {
    return groupSlashCommands(filterSlashCommands(allSlashCommands, slashFilter))
  }, [allSlashCommands, slashFilter])
  const filteredCommands = filteredCommandGroups.ordered
  const isSlashMenuVisible = slashMenuOpen && filteredCommands.length > 0
  const pendingSlashUiAction = input.trim().startsWith('/')
    ? resolveSlashUiAction(input.trim().slice(1), workspace, 'draft')
    : null

  const exactSlashCommand = useMemo(() => {
    const normalized = slashFilter.trim().toLowerCase()
    if (!normalized) return null
    return filteredCommands.find((command) => command.name.toLowerCase() === normalized) ?? null
  }, [filteredCommands, slashFilter])
  const waitingForModel = loadingModel && (!pendingSlashUiAction || pendingSlashUiAction.type === 'model')
  const canSubmit = (
    input.trim().length > 0 ||
    attachments.length > 0 ||
    !!workDir
  ) && !isSubmitting && !waitingForModel && repositoryLaunchReady && !expertise.blocked

  useEffect(() => {
    setSlashSelectedIndex(0)
  }, [slashFilter])

  useEffect(() => {
    const activeItem = slashMenuOpen ? slashItemRefs.current[slashSelectedIndex] : null
    if (activeItem && typeof activeItem.scrollIntoView === 'function') {
      activeItem.scrollIntoView({ block: 'nearest' })
    }
  }, [slashMenuOpen, slashSelectedIndex])

  /**
   * Assigns the retained draft a real session without sending anything.
   *
   * Both Enter and a workspace control need this: the draft holds no server
   * session until then (the immutable agent profile has to be chosen first),
   * while every workspace panel is keyed by a session id. The draft is cleared
   * only when this call still owns it, so a late response cannot discard a
   * newer draft.
   */
  const createDraftSession = useCallback(async (chooseRuntime: boolean): Promise<DraftSession | null> => {
    const owner = connectionSignal()
    const isCurrent = () => !owner.aborted && getPhoneWorkspace() === workspace
    if (!isCurrent()) return null
    const runtimeStore = useSessionRuntimeStore.getState()
    const explicitDraftSelection = runtimeStore.selections[runtimeKey]
    const revision = draftRevision ?? useUIStore.getState().newSessionDraft?.revision
    // Run sends a snapshot. A workspace action instead transfers the latest editor contents.
    const phoneRun = workspace && draftRevision !== undefined && runSubmittingRef.current && !chooseRuntime
    const firstSend = phoneFirstSendRef.current
    let submittedDraft = savedDraft.current
    const previousCreationId = submittedDraft?.pendingCreationId
    const ownsDraft = () => mounted.current && useUIStore.getState().newSessionDraft?.revision === revision

    try {
      const defaultActiveProviderSelection = explicitDraftSelection
        ? null
        : resolveActiveProviderRuntimeSelection(
          activeProviderId,
          activeProviderName,
          providers,
          currentModel?.id,
        )
      // The DeepSeek account provider is built in, so it is not in the saved
      // list, but it resolves effort exactly like a saved DeepSeek provider.
      const activeCustomProvider = defaultActiveProviderSelection
        ? providers.find((provider) => provider.id === defaultActiveProviderSelection.providerId) ??
          (defaultActiveProviderSelection.providerId === DEEPSEEK_ACCOUNT_PROVIDER_ID
            ? buildDeepSeekAccountProvider()
            : undefined)
        : undefined
      const settings = useSettingsStore.getState()
      const defaultRuntimeSelection = defaultActiveProviderSelection && activeCustomProvider
        ? normalizeRuntimeSelection(
          { ...defaultActiveProviderSelection, effortLevel },
          activeCustomProvider.apiFormat,
          getBundledPresetReasoningProviderKind(activeCustomProvider.presetId),
          {
            provider: activeCustomProvider,
            currentModel: settings.activeProviderName === activeProviderName ? settings.currentModel : null,
            availableModels: settings.availableModels,
          },
        )
        : defaultActiveProviderSelection && (
          defaultActiveProviderSelection.providerId === OPENAI_OFFICIAL_PROVIDER_ID ||
          defaultActiveProviderSelection.providerId === GROK_OFFICIAL_PROVIDER_ID
        )
          // Built-in providers are not in the saved list. Without an explicit
          // effort the server runs the model default while the selector shows
          // the global value, so resolve it against the model's catalog here.
          ? normalizeRuntimeSelection({ ...defaultActiveProviderSelection, effortLevel })
          : defaultActiveProviderSelection
      const submittedSelection = explicitDraftSelection ?? defaultRuntimeSelection
      const account = bindDraftAccount(submittedSelection, providers)

      // Check the provider this turn will use even if the default changes.
      const authSelection = explicitDraftSelection ?? (workspace ? requestedSelection : account)
      const authStatus = chooseRuntime ? null : authSelection
        ? await providersApi.authStatus(authSelection.providerId ?? CLAUDE_OFFICIAL_PROVIDER_ID)
        : await providersApi.authStatus()
      if (!isCurrent()) return null
      if (authStatus && !authStatus.hasAuth) {
        const providerName = resolveProviderName(
          explicitDraftSelection ? explicitDraftSelection.providerId : activeProviderId,
          providers,
          t,
        )
        const modelName = explicitDraftSelection?.modelId ?? currentModel?.name ?? currentModel?.id
        const message = modelName
          ? t('empty.noCredentials', { model: modelName, provider: providerName })
          : t('empty.noCredentialsProvider', { provider: providerName })
        addToast({
          type: 'warning',
          message: projectRoot ? t('settings.providers.apiKeyEmpty.description') : message,
        })
        useUIStore.getState().setPendingSettingsTab('providers')
        useTabStore.getState().openTab(SETTINGS_TAB_ID, t('sidebar.settings'), 'settings')
        return null
      }
      const claudeOAuthRuntimeSelection = !explicitDraftSelection &&
        authStatus?.source === 'claude-oauth' &&
        activeProviderId === null &&
        currentModel?.id
        ? {
            providerId: null,
            modelId: currentModel.id,
            effortLevel,
          }
        : undefined
      const runtimeSelection = submittedSelection ?? claudeOAuthRuntimeSelection
      // The draft may have waited for hours. A branch chosen for the user is
      // decided again now, against the checkout as it is: the server switches
      // to any launch branch that is not the current one.
      const launchBranch = selectedBranch && repositoryLaunchRef.current
        ? await repositoryLaunchRef.current.resolveLaunchBranch()
        : selectedBranch
      if (!isCurrent() || firstSend?.keepDraft || (!chooseRuntime && isModelLoading(useProviderStore.getState()))) return null
      const repository = !chooseRuntime && launchBranch ? { branch: launchBranch, worktree: useWorktree } : undefined
      const sessionId = await createSession(
        workDir || undefined,
        {
          ...(repository && { repository }),
          permissionMode: draftPermissionMode,
          ...(isLean ? { agentProfile } : {}),
          ...(selection && { expertise: selection }),
        },
        workspace && draftRevision !== undefined ? {
          pendingId: previousCreationId,
          signal: firstSend?.controller.signal,
          current: () => isCurrent() && ownsDraft() &&
            savedDraft.current === submittedDraft && workspace.getProjectDraft(origin) === submittedDraft &&
            (!submittedDraft || workspace.newDraft === submittedDraft),
          save: pendingCreationId => {
            const editor = submittedDraft ?? { ...draftComposerRef.current, workDir, team: false, origin }
            submittedDraft = { ...editor, pendingCreationId }
            savedDraft.current = submittedDraft
            if (firstSend) firstSend.draft = submittedDraft
            workspace.saveNewDraft(submittedDraft, origin)
          },
        } : undefined,
      )
      if (!isCurrent()) return null
      // Edits can copy a provisional key while the native write is pending.
      // A canceled POST keeps the previous receipt. A confirmed one consumes it.
      const edited = savedDraft.current
      if (workspace && submittedDraft?.pendingCreationId && edited !== submittedDraft && ownsDraft() &&
          edited?.pendingCreationId === submittedDraft.pendingCreationId && workspace.newDraft === edited) {
        savedDraft.current = { ...edited, pendingCreationId: sessionId ? undefined : previousCreationId }
        workspace.saveNewDraft(savedDraft.current, origin)
      }
      if (!sessionId) return null
      // A project switch or edit during creation detaches the submitted
      // snapshot. It must neither take focus nor consume the replacement.
      const currentDraft = useUIStore.getState().newSessionDraft
      const detached = !!phoneRun && !!currentDraft &&
        (currentDraft.revision !== revision || savedDraft.current !== submittedDraft)
      if (firstSend && workspace) {
        // Recovering the session ID alone does not prove the first turn is unsent.
        const alreadyHandedOff = !!submittedDraft?.pendingCreationId && workspace.hasSessionDraft(sessionId)
        const leftDraft = () => firstSend.keepDraft || firstSend.tabId !== useTabStore.getState().activeTabId ||
          (!detached && !ownsDraft())
        if (!leftDraft() && !alreadyHandedOff) {
          firstSend.background = detached
          if (firstSend.durable) {
            // From this point recovery belongs to the real session. The project
            // may already contain an independent edit made during creation.
            if (!submittedDraft || !workspace.transferFirstDraft(sessionId, submittedDraft, origin, firstSend.content, repository)) {
              throw new Error(t('chat.phoneDraftSaveFailed'))
            }
            firstSend.pending = workspace.getPendingFirstDraft(sessionId)
          } else if (firstSend.draft) {
            firstSend.releaseDraft = workspace.holdFirstDraft(sessionId)
          }
          // Keep the draft's model until the handshake hands off to this session.
          if (runtimeSelection) runtimeStore.setSelection(sessionId, runtimeSelection)
          firstSend.sessionId = sessionId
          firstSend.repository = repository
          try {
            connectToSession(sessionId)
            if (!isCurrent()) return null
            // Pin the request before yielding. A second choice can have the
            // same provider and model and settle while the socket is opening.
            const session = useChatStore.getState().sessions[sessionId]
            const requestId = session?.awaitingRuntime?.requestId ?? session?.confirmedRuntimeRequestId
            firstSend.runtimeRequestId = requestId
            // Keep hidden-session cleanup from releasing the pending socket.
            useChatStore.getState().setPreparingTurn(sessionId, true)
            const { signal } = firstSend.controller
            const opened = await wsManager.waitForInitialOpen(sessionId, signal)
            if (opened && account && requestId) await waitForAccountRuntime(sessionId, requestId, signal)
            if (opened && !signal.aborted && isCurrent() &&
                (!account || (matchesDraftAccount(sessionId, account) && isAccountRuntimeConfirmed(sessionId, requestId)))) {
              firstSend.result = firstSend.durable
                ? await commitFirstDraft(workspace, sessionId, firstSend.controller)
                : 'ready'
            }
          } catch {
            // Opening the transport can fail before any message was sent.
            firstSend.result = 'canceled'
          }
          phoneFirstSendRef.current = null
          if (!isCurrent()) return null
        }
        if (leftDraft() || alreadyHandedOff) {
          const { tabs, activeTabId } = useTabStore.getState()
          const active = tabs.find(tab => tab.sessionId === activeTabId)
          useSessionStore.getState().setActiveSession(active?.type === 'session' ? active.sessionId : null)
          if (alreadyHandedOff) {
            if (ownsDraft()) addToast({ type: 'warning', message: t('teams.memberDeliveryUnknown') })
            return null
          }
          if (firstSend.durable) {
            const pending = workspace.getPendingFirstDraft(sessionId)
            if (pending !== firstSend.pending) return null
            if (pending && !ownsDraft()) {
              workspace.restoreFirstDraft(sessionId)
              return null
            }
            const current = workspace.getProjectDraft(origin)
            if (submittedDraft && ownsDraft() && savedDraft.current === submittedDraft &&
                (current === submittedDraft || (!current && !workspace.newDraft))) {
              savedDraft.current = { ...submittedDraft, pendingCreationId: undefined }
              workspace.saveNewDraft(savedDraft.current, origin)
            }
            if (pending) workspace.finishFirstDraft(sessionId)
            if (!tabs.some(tab => tab.sessionId === sessionId) && !workspace.hasSessionDraft(sessionId)) {
              useChatStore.getState().disconnectSession(sessionId)
              void useSessionStore.getState().deleteSession(sessionId, 'placeholder').catch(() => {})
            }
          }
          return null
        }
      }
      const ownedDraft = !detached && ownsDraft()
      const selections = useSessionRuntimeStore.getState().selections
      if (explicitDraftSelection && ownedDraft && selections[runtimeKey] === explicitDraftSelection) {
        // Never move a pending draft back over a settled or replaced selection.
        if (firstSend?.sessionId && selections[sessionId] !== explicitDraftSelection) runtimeStore.clearSelection(runtimeKey)
        else runtimeStore.moveSelection(runtimeKey, sessionId)
      } else if (runtimeSelection && !firstSend?.sessionId) {
        runtimeStore.setSelection(sessionId, runtimeSelection)
      }
      if (chooseRuntime) {
        const chat = useChatStore.getState()
        chat.setComposerDraft(sessionId, draftComposerRef.current)
        if (workDir) chat.setRepositoryLaunchDraft(sessionId, {
          workDir, branch: launchBranch, branchAutomatic, useWorktree,
        })
      }
      // A workspace action transfers the editor without sending a first turn.
      if (!firstSend && ownedDraft && workspace && savedDraft.current &&
          workspace.getProjectDraft(origin) === savedDraft.current) {
        workspace.saveNewDraft(undefined, origin)
        savedDraft.current = undefined
      }
      if (ownedDraft && !useUIStore.getState().draftWorkspaceRequest) {
        useUIStore.setState({ newSessionDraft: null })
      }
      return { sessionId, ownedDraft, account }
    } catch (error) {
      if (!isCurrent()) return null
      addToast({
        type: 'error',
        message: resolveCreateSessionErrorMessage(error, t),
      })
      return null
    }
  }, [
    activeProviderId,
    activeProviderName,
    addToast,
    agentProfile,
    branchAutomatic,
    connectToSession,
    createSession,
    currentModel?.id,
    currentModel?.name,
    draftPermissionMode,
    draftRevision,
    effortLevel,
    isLean,
    origin,
    projectRoot,
    providers,
    requestedSelection,
    runtimeKey,
    selection,
    selectedBranch,
    t,
    useWorktree,
    workDir,
    workspace,
  ])

  const materializeDraftSession = useCallback((chooseRuntime = false) => {
    const revision = draftRevision ?? useUIStore.getState().newSessionDraft?.revision
    const cached = materializingRef.current
    if (cached && cached.revision === revision) return cached.promise

    const promise = createDraftSession(chooseRuntime)
    const materialization = { revision, promise }
    materializingRef.current = materialization
    void promise.then((result) => {
      if (materializingRef.current !== materialization) return
      const pendingRequest = useUIStore.getState().draftWorkspaceRequest
      const draftStillOwnsRequest =
        result !== null &&
        pendingRequest?.revision === revision &&
        useUIStore.getState().newSessionDraft?.revision === revision
      if (!draftStillOwnsRequest) materializingRef.current = null
    })
    return promise
  }, [createDraftSession, draftRevision])

  const handleSubmit = async (chooseRuntime = false) => {
    const text = input.trim()
    if (!visible || getPhoneWorkspace() !== workspace || isReadingFiles() || isSubmitting || runSubmittingRef.current ||
        !repositoryLaunchReady || expertise.blocked || (!chooseRuntime && !canSubmit)) return
    const slashUiAction = chooseRuntime ? null : pendingSlashUiAction
    if (slashUiAction?.type === 'unavailable') {
      addToast({ type: 'info', message: t(slashUiAction.message) })
      return
    }
    draftActions.edited()
    if (isLean && isUnsupportedLeanSlashInput(text, [...allSlashCommands, ...slashCommands, ...getLocalizedFallbackCommands(t)], listedLeanNames)) {
      addToast({ type: 'info', message: t('agentProfile.draftCommandUnavailable') })
      return
    }

    if (isLean && draftPermissionMode === 'plan') {
      addToast({ type: 'info', message: t('agentProfile.planUnavailable') })
      return
    }

    if (slashUiAction?.type === 'panel') {
      setLocalSlashPanel(slashUiAction.command as LocalSlashCommandName)
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (slashUiAction?.type === 'settings') {
      useUIStore.getState().setPendingSettingsTab(slashUiAction.tab)
      useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (slashUiAction?.type === 'model') {
      modelSelectorRef.current?.open()
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (!chooseRuntime && openModelPickerIfNeeded()) return
    const submittedTabId = useTabStore.getState().activeTabId
    // Inline @-mentions go out as the `@"absolute path"` text the CLI parses,
    // serialized from the live document; the bubble keeps the pill text.
    const serializedText = (composerRef.current?.getModelContent() ?? input).trim()
    const sessionReferences = getSessionReferences(input, mentions)
    const { payload: attachmentPayload } = composerMessageAttachments(attachments)
    // Agent Team armed in the + menu: the model gets the team instruction,
    // the bubble keeps what the user typed.
    const sendAsTeam = capabilityMenu.agentTeamArmed
    const launchAgentType = launchAgentTypeRef.current
    const expertPrefix = launchAgentType ? `/agent ${launchAgentType} ` : ''
    const prefix = expertPrefix || (sendAsTeam ? withAgentTeamRequest('') + '\n\n' : '')
    const composer = { text: input, mentions, prefix }
    const outboundContent = expertPrefix
      ? expertPrefix + serializedText
      : sendAsTeam ? withAgentTeamRequest(serializedText) : serializedText
    const hasMessage = !!serializedText || attachmentPayload.length > 0
    const selectedCommand = !isLean && !sendAsTeam && !expertPrefix ? picked : undefined
    // Check the complete frame before session creation consumes the draft.
    // Choosing a runtime only transfers the unsent draft.
    if (!chooseRuntime && hasMessage && !checkUserMessageBudget(userMessageFrame(
      outboundContent, attachmentPayload, sessionReferences, undefined, turnExpertise, selectedCommand,
    ))) {
      return
    }
    if (workspace) useTabStore.getState().noteDraftInput()
    const firstSend: PhoneFirstSend | null = workspace && hasMessage && !chooseRuntime
      ? {
          controller: watchPhoneFirstSend(), tabId: submittedTabId, content: outboundContent,
          draft: draftRevision === undefined ? undefined : savedDraft.current,
          durable: workspace.durableDrafts && draftRevision !== undefined,
        }
      : null
    phoneFirstSendRef.current = firstSend
    setIsSubmitting(true)
    runSubmittingRef.current = true
    setMaterializationAttempt((attempt) => attempt + 1)
    const owner = connectionSignal()
    const isCurrent = () => !owner.aborted && getPhoneWorkspace() === workspace
    try {
      const materialized = await materializeDraftSession(chooseRuntime)
      if (!materialized || !isCurrent()) return
      const { sessionId, ownedDraft, account } = materialized
      const stillOnDraft = ownedDraft && useTabStore.getState().activeTabId === submittedTabId
      if (ownedDraft) {
        if (stillOnDraft) {
          setActiveView('code')
          useTabStore.getState().openTab(sessionId, 'New Session')
        }
      } else {
        const activeTab = useTabStore.getState().tabs.find(tab => tab.sessionId === useTabStore.getState().activeTabId)
        useSessionStore.getState().setActiveSession(activeTab?.type === 'session' ? activeTab.sessionId : null)
        if (firstSend && !firstSend.background) return
      }
      if (!firstSend) connectToSession(sessionId)
      if (chooseRuntime) {
        invalidateFiles()
        return
      }
      const chat = useChatStore.getState()
      const latest = draftComposerRef.current
      // Every document edit projects a new mentions array, even when the
      // same label was retyped without its pill. Uploads belong to the click.
      const edited = latest.input !== input || latest.mentions !== mentions || latest.selectedCommand !== picked
      if (!firstSend && edited && latest.input) {
        chat.setComposerDraft(sessionId, { ...latest, attachments: [] })
      }
      if (hasMessage) {
        // Opening the tab can run subscribers before control returns to this editor.
        if (!isCurrent()) return
        if (firstSend?.durable && (!firstSend.pending || workspace?.getPendingFirstDraft(sessionId) !== firstSend.pending)) return
        const cancelled = firstSend && (firstSend.result !== 'ready' || (!stillOnDraft && !firstSend.background) ||
          firstSend.controller.signal.aborted || !wsManager.isSynchronized(sessionId))
        const send = () => {
          // A native handoff can replace the selection after opening the tab.
          if (!isCurrent() || firstSend?.controller.signal.aborted || isModelLoading(useProviderStore.getState())) return false
          if (account && (!matchesDraftAccount(sessionId, account) ||
              (firstSend && !isAccountRuntimeConfirmed(sessionId, firstSend.runtimeRequestId)))) return false
          return sendMessage(sessionId, outboundContent, attachmentPayload, {
            displayContent: text,
            composer,
            sessionReferences,
            ...(selectedCommand && { selectedCommand }),
            ...(turnExpertise && { expertise: turnExpertise }),
          })
        }
        const firstTurn = { team: sendAsTeam, repository: firstSend?.repository }
        const snapshot = cancelled && ownedDraft ? savedDraft.current : firstSend?.draft
        const sent = snapshot && workspace && !firstSend?.durable
          ? workspace.transferFirstDraft(sessionId, snapshot, origin, outboundContent, cancelled ? false : send, firstTurn)
          : !cancelled && send()
        // Dispatch can synchronously replace the host, even on a refusal.
        if (!isCurrent()) return
        if (sent === false) {
          if (firstSend?.durable && workspace) {
            const retry = workspace.restoreFirstDraft(sessionId)
            if (retry) chat.setComposerDraft(sessionId, retry)
            addToast({ type: 'error', message: t(firstSend.result === 'storage' ? 'chat.phoneDraftSaveFailed' : 'chat.antigravity.sendFailed') })
          } else if (firstSend) {
            const retry = firstSend.background ? { input, mentions, attachments, selectedCommand } : latest
            chat.setComposerDraft(sessionId, { ...retry, phoneFirstTurn: firstTurn })
            if (firstSend.repository?.branch) chat.setRepositoryLaunchDraft(sessionId, {
              workDir, branch: firstSend.repository.branch, branchAutomatic, useWorktree,
            })
            if (cancelled) addToast({ type: 'error', message: t('chat.antigravity.sendFailed') })
          } else if (edited || expertPrefix || sendAsTeam) {
            // Keep the newer editor and hold the original structured send for manual retry.
            chat.queueUserMessage(sessionId, {
              paused: true, content: outboundContent, displayContent: text, attachments: attachmentPayload,
              composer, sessionReferences,
              ...(selectedCommand && { selectedCommand }),
              ...(turnExpertise && { expertise: turnExpertise }),
            })
          } else {
            chat.setComposerDraft(sessionId, latest)
          }
          return
        }
        if (firstSend?.draft && savedDraft.current === firstSend.draft) savedDraft.current = undefined
        draftActions.remember(sessionId, text)
        if (launchAgentType) {
          launchAgentTypeRef.current = null
          setHasExpertLaunch(false)
        }
      }
      recordRecentSkills(mentions.flatMap(mention => mention.kind === 'skill' && mention.id ? [mention.id] : []))
      if (workspace && !ownedDraft) return
      if (sendAsTeam) capabilityMenu.disarmAgentTeam()
      replaceComposerInput('', [])
      setAttachments([])
    } catch (error) {
      if (!isCurrent()) return
      addToast({
        type: firstSend?.sessionId ? 'warning' : 'error',
        message: firstSend?.sessionId ? t('teams.memberDeliveryUnknown') : resolveCreateSessionErrorMessage(error, t),
      })
    } finally {
      firstSend?.releaseDraft?.()
      firstSend?.controller.abort()
      if (firstSend?.sessionId && isCurrent()) {
        useChatStore.getState().setPreparingTurn(firstSend.sessionId, false)
      }
      phoneFirstSendRef.current = null
      runSubmittingRef.current = false
      setIsSubmitting(false)
    }
  }

  // A workspace action belongs to its draft even if session creation is also
  // being driven by Run. Keep it queued until one shared creation has completed.
  useEffect(() => {
    const request = draftWorkspaceRequest
    if (!request || !visible || readingFiles || loadingModel || expertise.blocked || draftRevision === undefined || request.revision !== draftRevision) return
    if (workspaceRequestInFlightRef.current.has(request.nonce)) return
    if (workspaceRequestAttemptRef.current.get(request.nonce) === materializationAttempt) return
    workspaceRequestAttemptRef.current.set(request.nonce, materializationAttempt)
    if (!runSubmittingRef.current && openModelPickerIfNeeded()) return
    workspaceRequestInFlightRef.current.add(request.nonce)

    const draftWorkDir = workDir
    const runAlreadySubmitting = runSubmittingRef.current
    const owner = connectionSignal()
    const isCurrent = () => !owner.aborted && getPhoneWorkspace() === workspace
    setIsSubmitting(true)
    void (async () => {
      let consumed = false
      try {
        const materialized = await materializeDraftSession()
        if (!isCurrent()) return
        const currentRequest = useUIStore.getState().draftWorkspaceRequest
        if (
          !materialized ||
          !materialized.ownedDraft ||
          currentRequest?.nonce !== request.nonce ||
          currentRequest.revision !== request.revision
        ) {
          if (materialized && !materialized.ownedDraft) reportDraftWorkspaceStaleRequest()
          return
        }

        const { sessionId } = materialized
        const activeTabId = useTabStore.getState().activeTabId
        if (activeTabId === request.originatingTabId && useUIStore.getState().activeView === request.originatingView) {
          setActiveView('code')
        }
        useTabStore.getState().openTab(sessionId, t('sidebar.newSession'))
        if (activeTabId !== request.originatingTabId && activeTabId !== sessionId) useTabStore.getState().setActiveTab(activeTabId)
        connectToSession(sessionId)
        // The editor stays usable during creation; carry its latest content.
        const { input: draftText, attachments: draftAttachments, mentions: draftMentions, agentTeam, selectedCommand } = draftComposerRef.current
        if (!runAlreadySubmitting && (draftText || draftAttachments.length > 0 || draftMentions.length > 0 || agentTeam)) {
          useChatStore.getState().queueComposerPrefill(sessionId, {
            text: draftText,
            attachments: draftAttachments.map(toUIAttachment),
            mentions: draftMentions,
            ...(selectedCommand && { selectedCommand }),
            ...(agentTeam && { agentTeam }),
            mode: 'replace',
          })
        }

        const createdSession = useSessionStore.getState().sessions.find((session) => session.id === sessionId)
        const bottomCwd = getSessionBrowsablePath(createdSession) ?? draftWorkDir
        const panels = useWorkspaceStore.getState()
        if (request.action === 'toggle-side') {
          panels.toggleWorkspace(sessionId)
        } else if (request.action === 'toggle-bottom') {
          panels.toggleBottomPanel(sessionId, bottomCwd)
        } else {
          panels.toggleWorkspace(sessionId)
          panels.toggleFullscreen(sessionId)
        }
        consumed = true
      } finally {
        if (mounted.current) setIsSubmitting(false)
        if (consumed && isCurrent()) {
          useUIStore.getState().clearDraftWorkspaceRequest(request.nonce)
          if (useUIStore.getState().newSessionDraft?.revision === request.revision) {
            useUIStore.setState({ newSessionDraft: null })
          }
          if (materializingRef.current?.revision === request.revision) {
            materializingRef.current = null
          }
        }
        workspaceRequestInFlightRef.current.delete(request.nonce)
      }
    })()
  }, [
    attachments,
    connectToSession,
    draftRevision,
    draftWorkspaceRequest,
    expertise.blocked,
    setActiveView,
    input,
    materializationAttempt,
    materializeDraftSession,
    openModelPickerIfNeeded,
    mentions,
    loadingModel,
    readingFiles,
    t,
    visible,
    workDir,
    workspace,
  ])

  const handleComposerChange = (value: string, nextMentions: ComposerMention[]) => {
    draftActions.edited()
    onTextEdit(input, value)
    // Tab restoration can finish before React commits this editor transaction.
    if (draftRevision !== undefined) {
      useUIStore.getState().setNewSessionDraftContent(draftRevision, hasDraftContent(value))
    }
    if (launchAgentTypeRef.current && value.trim() === '') {
      launchAgentTypeRef.current = null
      setHasExpertLaunch(false)
    }
    setInput(value)
    setMentions(nextMentions)
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? value.length
    const token = findSlashToken(value, cursorPos)
    if (!token) {
      setSlashMenuOpen(false)
    } else {
      setSlashFilter(token.filter)
      setSlashMenuOpen(true)
    }

    // Detect @ trigger for file search, skipping an `@` that belongs to an
    // existing mention pill.
    const textBeforeCursor = value.slice(0, cursorPos)
    let pos = -1
    for (let i = textBeforeCursor.length - 1; i >= 0; i--) {
      const ch = textBeforeCursor[i]!
      if (ch === '@') {
        if (i === 0 || /\s/.test(textBeforeCursor[i - 1]!)) {
          pos = i
          break
        }
        break
      }
      if (/\s/.test(ch)) {
        break
      }
    }
    if (pos >= 0 && findMentionRanges(value, nextMentions).some((range) => pos >= range.start && pos < range.end)) {
      pos = -1
    }
    if (pos < 0) {
      setFileSearchOpen(false)
      setAtFilter('')
      setAtCursorPos(-1)
    } else {
      setAtFilter(textBeforeCursor.slice(pos + 1))
      setAtCursorPos(pos)
      setSlashMenuOpen(false)
      setFileSearchOpen(true)
    }
  }

  const handleComposerKeyDown = (event: KeyboardEvent): boolean => {
    // Ignore key events during IME composition (e.g. Chinese input method)
    if (event.isComposing || event.keyCode === 229) return false

    // Route reference selection and directory navigation to the unified menu
    if (fileSearchOpen) {
      const key = event.key
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === 'Tab' || key === 'Escape') {
        event.preventDefault()
        if (key === 'Escape') {
          setFileSearchOpen(false)
          setAtFilter('')
          setAtCursorPos(-1)
          return true
        }
        fileSearchRef.current?.handleKeyDown(event)
        return true
      }
      return false
    }

    if (slashMenuOpen && filteredCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSlashSelectedIndex((prev) => (prev + 1) % filteredCommands.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSlashSelectedIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length)
        return true
      }
      if ((event.key === 'Enter' && pendingSlashUiAction?.type !== 'unavailable') || event.key === 'Tab') {
        const selected = filteredCommands[slashSelectedIndex]
        if (
          event.key === 'Enter' &&
          exactSlashCommand &&
          !composerReferences.some(item => item.kind === selected?.kind && (item.id === selected?.name || item.name === selected?.name)) &&
          selected?.name.toLowerCase() === exactSlashCommand.name.toLowerCase() &&
          slashFilter.trim().toLowerCase() === exactSlashCommand.name.toLowerCase() &&
          shouldSubmitOnEnter(event, chatSendBehavior)
        ) {
          event.preventDefault()
          void handleSubmit()
          return true
        }
        event.preventDefault()
        if (selected) selectSlashCommand(selected.name)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashMenuOpen(false)
        return true
      }
    }

    if (draftActions.onKeyDown(event)) return true

    if (shouldSubmitOnEnter(event, chatSendBehavior)) {
      event.preventDefault()
      void handleSubmit()
      return true
    }
    return false
  }

  const handleComposerPaste = (event: ClipboardEvent): boolean => {
    const files = event.clipboardData ? getDataTransferFiles(event.clipboardData) : []
    if (files.length === 0) return false

    event.preventDefault()
    readFiles(files)
    return true
  }

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((attachment) => attachment.id !== id))
  }

  const selectSlashCommand = (command: string) => {
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
    const option = allSlashCommands.find(item => item.name === command)
    let nextCursor: number
    const reference = (option?.kind === 'skill' || option?.kind === 'plugin')
      ? composerReferences.find(item => item.kind === option.kind && (item.id === command || item.name === command))
      : undefined
    if (reference) {
      const mention = composerReferenceToMention(reference)
      const trigger = findSlashToken(input, cursorPos)
      if (!trigger) return
      const inserted = insertMentionIntoText(input, mentions, trigger.start, cursorPos, mention)
      setInput(inserted.text)
      setMentions(inserted.mentions)
      nextCursor = inserted.cursorPos
    } else {
      const replacement = replaceSlashCommand(input, cursorPos, command)
      if (!replacement) return
      setInput(replacement.value)
      nextCursor = replacement.cursorPos
    }
    setSlashMenuOpen(false)
    requestAnimationFrame(() => {
      composerRef.current?.focus()
      composerRef.current?.setSelectionOffsets(nextCursor)
    })
  }

  const insertSlashCommand = () => {
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
    const replacement = insertSlashTrigger(input, cursorPos)
    setInput(replacement.value)
    setPlusMenuOpen(false)
    setSlashFilter('')
    setSlashMenuOpen(true)
    focusAfterTool(replacement.cursorPos)
  }

  const insertToolMention = (mention: NewComposerMention) => {
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
    const inserted = insertMentionIntoText(input, mentions, cursorPos, cursorPos, mention)
    setInput(inserted.text)
    setMentions(inserted.mentions)
    focusAfterTool(inserted.cursorPos)
  }

  // See ChatInput: the phone's + sheet holds the controls that left the
  // toolbar, and a row hands over to that control's own sheet.
  const openFromComposerSheet = (open: () => void) => {
    setPlusMenuOpen(false)
    requestAnimationFrame(open)
  }
  const mobileComposerSettings: MobileComposerSetting[] = isMobileComposer
    ? [
      {
        key: 'permission',
        icon: <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('permMode.executionPermissions'),
        value: t(PERMISSION_MODE_LABEL_KEYS[draftPermissionMode]),
        onSelect: () => openFromComposerSheet(() => permissionSelectorRef.current?.open()),
      },
      {
        key: 'model',
        icon: <Cpu size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('chat.mobileSheet.model'),
        value: draftModelLabel,
        disabled: isSubmitting || loadingModel,
        onSelect: () => openFromComposerSheet(() => modelSelectorRef.current?.open()),
      },
      // The mode has no chip on a phone's toolbar: it covered the "+".
      ...(leanModeEnabled ? [{
        key: 'agentProfile',
        icon: <Feather size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('agentProfile.label'),
        value: t(isLean ? 'agentProfile.lean' : 'agentProfile.standard'),
        disabled: isSubmitting,
        onSelect: () => openFromComposerSheet(() => agentProfileRef.current?.open()),
      }] : []),
    ]
    : []

  // The "+" capability menu: the shared hook owns data and navigation actions,
  // these handlers are only the composer-local edits. Kept identical to
  // ChatInput's block on purpose — the two composers are one control.
  // Desktop: first in the trailing group, as a quiet glyph until writes run
  // unattended. A phone keeps it after the chips, where it only shows then.
  const permissionSelector = (
    <PermissionModeSelector
      ref={permissionSelectorRef}
      workDir={workDir}
      compact={isMobileComposer}
      trigger={isMobileComposer ? 'elevatedOnly' : 'quiet'}
      // On the desktop the trigger sits at the right of the card: a menu that
      // opened rightwards from it ran past the card and the window edge.
      menuAlign={isMobileComposer ? 'left' : 'right'}
      lean={isLean}
      value={draftPermissionMode}
      onChange={setDraftPermissionMode}
    />
  )

  const capabilityMenu = useCapabilityMenu({
    open: plusMenuOpen,
    initialTeamArmed: restored?.team,
    cwd: workDir,
    references: composerReferences,
    lean: isLean,
    // While the conversation is being created the mode is fixed, as it will be after.
    agentProfile: leanModeEnabled && !isMobileComposer
      ? { value: agentProfile, onChange: isSubmitting ? undefined : changeAgentProfile }
      : undefined,
    handlers: {
      onInsertMention: reference => insertToolMention(composerReferenceToMention(reference)),
      onInsertSlashText: (command) => {
        const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
        const replacement = insertCapabilityCommand(input, cursorPos, command)
        setInput(replacement.value, replacement.selectedCommand ?? null)
        focusAfterTool(replacement.cursorPos)
      },
      onAttachment: openPicker,
      onSlashTrigger: insertSlashCommand,
      onSaveWorkflow: () => setLocalSlashPanel('save-workflow'),
      onReferencesChanged: () => setReferencesVersion(version => version + 1),
      onClose: () => setPlusMenuOpen(false),
    },
  })

  // A project-only Run also pins the desktop draft until creation finishes.
  const team = capabilityMenu.agentTeamArmed
  draftComposerRef.current = { input, attachments, mentions, selectedCommand: picked, ...(team && { agentTeam: team }) }
  const hasDraftContent = (text: string) =>
    text.trim().length > 0 || attachments.length > 0 || isSubmitting || (!!workspace && team)
  const hasUnsentContent = hasDraftContent(input)
  useEffect(() => {
    const firstSend = phoneFirstSendRef.current
    if (!firstSend) return
    // The new session already has the submitted permissions. Keep the
    // original editor for a new explicit launch with the revised choices.
    firstSend.keepDraft = true
    firstSend.controller.abort()
  }, [visible, draftPermissionMode, team, workDir, agentProfile])

  useEffect(() => {
    if (draftRevision === undefined) return
    useUIStore.getState().setNewSessionDraftContent(draftRevision, hasUnsentContent)
  }, [draftRevision, hasUnsentContent])

  useEffect(() => {
    if (!workspace || getPhoneWorkspace() !== workspace || draftRevision === undefined ||
        useUIStore.getState().newSessionDraft?.revision !== draftRevision) return
    // A newer native draft can take over the device slot while this editor is still mounted.
    const firstSend = phoneFirstSendRef.current
    const transferred = firstSend?.durable && firstSend.sessionId && firstSend.draft === savedDraft.current
    if (firstSend && savedDraft.current !== workspace.newDraft &&
        (!transferred || workspace.newDraft || workspace.getProjectDraft(origin))) return
    const pendingCreationId = transferred ? undefined : savedDraft.current?.pendingCreationId
    const draft = input.trim() || attachments.length || team || pendingCreationId
      ? { ...savedDraft.current, input, mentions, attachments, selectedCommand: picked, workDir, team, origin, pendingCreationId }
      : undefined
    if (draft || savedDraft.current) workspace.saveNewDraft(draft, origin)
    savedDraft.current = draft
  }, [workspace, draftRevision, origin, input, mentions, attachments, workDir, team, picked])

  const heroProject = workDir && workDir !== projectRoot
    ? (resolveProjectDisplayName(workDir) ?? projectTitle(workDir))
    : null
  const showDraftAction = !!input.trim() && !isSubmitting && !loadingModel && !needsModelChoice && !unavailable && !unconfirmedDefault
  // A draft already typed is kept: the suggestion goes on a new line.
  const insertSuggestion = (text: string) => {
    const next = input.trim() ? `${input}\n${text}` : text
    setInput(next)
    requestAnimationFrame(() => {
      composerRef.current?.focus()
      composerRef.current?.setSelectionOffsets(next.length)
    })
  }

  const starter = (
    <NewSessionStarter
      projectPath={workDir || null}
      projectLabel={heroProject}
      expertise={turnExpertise?.ids}
      onSuggestion={insertSuggestion}
    />
  )

  return (
    // The new-session page (「素」, su-12). On desktop the composer sits in the
    // flow between the hero (bottom-aligned) and the starter row (top-aligned),
    // which puts it just above the middle of the page. On a phone it stays
    // docked to the bottom edge, above the keyboard, and the project sits at
    // the top, where the keyboard cannot cover it and it is read before Send.
    <div className="relative flex flex-1 flex-col overflow-hidden bg-[var(--color-surface)]">
      {creationDialog}
      {isMobileComposer && (
        <div data-testid="empty-session-mobile-launch" className="flex shrink-0 justify-center px-4 pt-1">
          {projectRoot && workspace ? (
            visible && (
              <DirectoryPicker
                value={workDir}
                disabled={isSubmitting}
                localProject={{
                  root: projectRoot,
                  draftPaths: workspace.projectDraftPaths,
                  onRetarget: hasUnsentContent || draftRuntimeSelection || pickedPermissionMode || isLean
                    ? handleWorkDirChange
                    : undefined,
                }}
                onChange={path => {
                  if (getPhoneWorkspace() !== workspace) return
                  const ui = useUIStore.getState()
                  if (draftRevision === undefined) handleWorkDirChange(path)
                  else if (ui.newSessionDraft?.revision === draftRevision) ui.startNewSessionDraft(path)
                }}
              />
            )
          ) : (
            <RepositoryLaunchControls
              ref={repositoryLaunchRef}
              workDir={workDir}
              onWorkDirChange={handleWorkDirChange}
              branch={selectedBranch}
              onBranchChange={setSelectedBranch}
              onBranchAutomaticChange={setBranchAutomatic}
              useWorktree={useWorktree}
              onUseWorktreeChange={setUseWorktree}
              onLaunchReadyChange={setRepositoryLaunchReady}
              onProjectKeyChange={setProjectKey}
              disabled={isSubmitting}
              visible={visible}
            />
          )}
        </div>
      )}
      <div className={`session-intro flex flex-col items-center ${
        workspace
          ? 'min-h-0 flex-1 gap-6 overflow-y-auto px-4 py-5 [&>*]:shrink-0 [&>:first-child]:mt-auto [&>:last-child]:mb-auto'
          : isMobileComposer
          ? 'min-h-0 flex-1 justify-center overflow-hidden px-6 pb-[230px] pt-6'
          : 'min-h-0 flex-1 justify-end overflow-hidden px-8 pb-7 pt-8'
      }`}>
        <NewSessionHeading project={heroProject} compact={isMobileComposer} hasExpertise={!!turnExpertise && !isMobileComposer} />
        {workspace && starter}
      </div>

      <div
        data-testid="empty-session-composer-shell"
        className={`session-entry flex justify-center ${
        workspace
          ? 'relative z-[var(--z-raised)] shrink-0 px-3 pb-2'
          : isMobileComposer
          ? 'absolute bottom-0 left-0 right-0 z-[var(--z-nav)] px-3 pb-[calc(env(safe-area-inset-bottom)+10px)]'
          : 'relative z-[var(--z-raised)] shrink-0 px-8'
      }`}
      >
        <div className={`flex w-full flex-col ${isMobileComposer ? 'max-w-none' : 'max-w-3xl'}`}>
          {isDesktopRuntime() && !isLean && !hasExpertLaunch && !capabilityMenu.agentTeamArmed && (
            <div className="mb-2 flex justify-center">
              <Button type="button" variant="secondary" size="sm" data-testid="choose-session-runtime"
                disabled={isSubmitting || expertise.blocked || !repositoryLaunchReady || dictationLive}
                onClick={() => void handleSubmit(true)}>
                {t('settings.runtime.native.choose')}
              </Button>
            </div>
          )}
          <div
            ref={panelRef}
            data-testid="empty-session-composer-panel"
            className={`glass-panel glass-panel--composer relative flex flex-col overflow-visible ${
              isMobileComposer ? 'rounded-[var(--radius-xl)] p-2' : 'workbench-composer rounded-[var(--radius-3xl)] p-3'
            } ${isDragActive ? 'composer-drop-target-active' : ''}`}
            {...dragHandlers}
          >
            {isDragActive && (
              <ComposerDropOverlay
                testId="empty-session-drop-overlay"
                title={t('chat.dropFilesTitle')}
                description={t('chat.dropFilesHint')}
              />
            )}

            <div className="contents">
              {fileSearchOpen && (
                <ComposerReferenceMenu
                  ref={fileSearchRef}
                  id={referenceMenuId}
                  compact={isMobileComposer}
                  references={composerReferences}
                  referencesLoading={referenceCurrent?.loading ?? true}
                  referencesError={referenceCurrent?.error}
                  onActiveChange={setReferenceOptionId}
                  cwd={workDir || ''}
                  filter={atFilter}
                  onNavigate={(relativePath) => {
                    if (atCursorPos < 0) return
                    const replacement = `@${relativePath}`
                    const tokenEnd = atCursorPos + 1 + atFilter.length
                    const newValue = `${input.slice(0, atCursorPos)}${replacement}${input.slice(tokenEnd)}`
                    const newCursorPos = atCursorPos + replacement.length
                    setInput(newValue)
                    setAtFilter(relativePath)
                    requestAnimationFrame(() => {
                      composerRef.current?.focus()
                      composerRef.current?.setSelectionOffsets(newCursorPos)
                    })
                  }}
                  onSelect={(mention) => {
                    if (atCursorPos < 0) return
                    const tokenEnd = atCursorPos + 1 + atFilter.length
                    const inserted = insertMentionIntoText(input, mentions, atCursorPos, tokenEnd, mention)
                    setInput(inserted.text)
                    setMentions(inserted.mentions)
                    setFileSearchOpen(false)
                    setAtFilter('')
                    setAtCursorPos(-1)
                    void composerRef.current?.focus()
                    requestAnimationFrame(() => {
                      composerRef.current?.setSelectionOffsets(inserted.cursorPos)
                    })
                  }}
                />
              )}

              {localSlashPanel && (
                <div ref={slashMenuRef}>
                  <LocalSlashCommandPanel
                    command={localSlashPanel}
                    cwd={workDir || undefined}
                    commands={allSlashCommands}
                    onClose={() => setLocalSlashPanel(null)}
                  />
                </div>
              )}

              {isSlashMenuVisible && (
                <SlashCommandMenu
                  ref={slashMenuRef}
                  id={slashMenuId}
                  groups={filteredCommandGroups}
                  isSearching={Boolean(slashFilter.trim())}
                  references={composerReferences}
                  selectedIndex={slashSelectedIndex}
                  itemRefs={slashItemRefs}
                  onSelect={selectSlashCommand}
                  onHighlight={setSlashSelectedIndex}
                  showKeyboardHints={!isMobileComposer}
                />
              )}

              {attachments.length > 0 && (
                <div className="px-2 pt-2">
                  <AttachmentGallery attachments={attachments} variant="composer" onRemove={removeAttachment} onFocusEditor={focusAfterRemoval} />
                </div>
              )}

              <div className="flex items-start">
                <MentionComposer
                  ref={composerRef}
                  rootRef={composerContainerRef}
                  value={input}
                  mentions={mentions}
                  onMentionClick={setReferenceDetail}
                  onChange={handleComposerChange}
                  onKeyDown={handleComposerKeyDown}
                  onPaste={handleComposerPaste}
                  onCompositionStart={dictation.compositionHandlers.onCompositionStart}
                  onCompositionEnd={dictation.compositionHandlers.onCompositionEnd}
                  placeholder={capabilityMenu.agentTeamArmed ? t('chat.capabilities.teamPlaceholder') : t('empty.placeholder')}
                  // `min-w-0`: see ChatInput — an unbreakable long run (URL,
                  // hash) otherwise grows this flex item past the panel.
                  className="flex-1 min-w-0"
                  editorClassName={`chat-reading-text overflow-y-auto px-2.5 text-[var(--color-text-primary)] ${
                    isMobileComposer ? 'min-h-[72px] max-h-[132px] pb-1 pt-2' : 'min-h-12 max-h-[200px] py-1'
                  }`}
                  aria={{
                    'aria-label': t('chat.messageLabel'),
                    role: isSlashMenuVisible || fileSearchOpen ? 'combobox' : 'textbox',
                    'aria-autocomplete': isSlashMenuVisible || fileSearchOpen ? 'list' : undefined,
                    'aria-expanded': isSlashMenuVisible || fileSearchOpen ? 'true' : undefined,
                    'aria-controls': fileSearchOpen ? referenceMenuId : isSlashMenuVisible ? slashMenuId : undefined,
                    'aria-activedescendant': fileSearchOpen ? referenceOptionId : isSlashMenuVisible
                      ? getSlashCommandOptionId(slashMenuId, slashSelectedIndex)
                      : undefined,
                  }}
                />
              </div>

              {/* No divider: the editor's bottom inset and this row's top inset
                  separate the two, exactly as in ChatInput. */}
              {/* The row has to hold the project, branch and model next to the
                  fixed controls, and the three had one budget: everything else
                  was `shrink-0`, so the project and branch paid for every
                  control that was added ("claude-cod…" / "…in"). With the lean
                  control on the row (desktop; a phone keeps it in the "+" sheet),
                  the trailing group takes what the leading
                  one leaves and gives up only the model's name, down to a floor;
                  when even that does not fit, it wraps to its own line instead
                  of squeezing the location. Without the control the row is the
                  one it always was. */}
              <div
                data-testid="empty-session-toolbar"
                data-model-row={!dictationLive || undefined}
                className={`composer-controls flex min-w-0 items-center justify-between pt-1.5 ${
                  isMobileComposer ? 'flex-wrap gap-1' : 'gap-2'
                }`}
              >
                {dictationLive && <VoiceRecordingBar dictation={dictation} mobile={isMobileComposer} />}
                <div data-testid="empty-session-toolbar-leading" hidden={dictationLive} className="composer-controls-start flex min-w-0 shrink items-center gap-1">
                  <ComposerTools
                    mobile={isMobileComposer}
                    open={plusMenuOpen}
                    onOpenChange={setPlusMenuOpen}
                    settings={mobileComposerSettings}
                    sections={capabilityMenu.sections}
                    cwd={workDir}
                    referencesLoading={referenceCurrent?.loading ?? true}
                    referencesError={referenceCurrent?.error}
                    onSelectFile={insertToolMention}
                    onAction={capabilityMenu.onAction}
                  />
                  <ComputerUseEnableDialog {...capabilityMenu.computerUseConsent} />
                  <AgentTeamsCostDialog allowDismiss {...capabilityMenu.agentTeamsNotice} />
                  {expertise.control}

                  {capabilityMenu.agentTeamArmed ? (
                    <AgentTeamChip touch={isMobileComposer} onRemove={capabilityMenu.disarmAgentTeam} />
                  ) : null}

                  {isLean && !isMobileComposer ? (
                    <AgentProfileChip onRemove={isSubmitting ? undefined : () => changeAgentProfile('standard')} />
                  ) : null}

                  {isMobileComposer ? permissionSelector : null}

                  {!isMobileComposer && (
                    <RepositoryLaunchControls
                      ref={repositoryLaunchRef}
                      workDir={workDir}
                      onWorkDirChange={handleWorkDirChange}
                      branch={selectedBranch}
                      onBranchChange={setSelectedBranch}
                      onBranchAutomaticChange={setBranchAutomatic}
                      useWorktree={useWorktree}
                      onUseWorktreeChange={setUseWorktree}
                      onLaunchReadyChange={setRepositoryLaunchReady}
                      onProjectKeyChange={setProjectKey}
                      disabled={isSubmitting}
                      visible={visible}
                      placement="toolbar"
                    />
                  )}
                </div>

                {/* A draft has used none of its context, so the usage ring is not
                    on this row: it appears with the session's first reading. */}
                <div
                  data-testid="empty-session-toolbar-trailing"
                  hidden={dictationLive}
                  className={isMobileComposer ? 'flex min-w-0 flex-1 items-center justify-end gap-1' : 'composer-controls-end flex shrink-0 items-center gap-1'}
                >
                  {leanModeEnabled && isMobileComposer && <AgentProfileControl
                    ref={agentProfileRef}
                    value={agentProfile}
                    onChange={changeAgentProfile}
                    disabled={isSubmitting}
                  />}
                  {!isMobileComposer ? permissionSelector : null}
                  <ModelSelector
                    ref={modelSelectorRef}
                    runtimeKey={runtimeKey}
                    disabled={isSubmitting || loadingModel}
                    compact={isMobileComposer}
                    fluid={isMobileComposer && showDraftAction}
                  />
                  {showDraftAction && (
                    <DraftActionButton actions={draftActions} mobile={isMobileComposer} />
                  )}
                  <VoiceInputButton dictation={dictation} blocked={isSubmitting} mobile={isMobileComposer} />
                  {/* Kept identical to ChatInput's send button — same
                      component, shape, size and icon. See the note there for
                      why the label went away. */}
                  <Button
                    variant="accent"
                    size="base"
                    shape="circle"
                    onClick={() => void handleSubmit()}
                    disabled={!canSubmit}
                    loading={readingFiles || waitingForModel}
                    aria-label={t('common.run')}
                    title={t('common.run')}
                    className={`shrink-0 ${isMobileComposer ? 'h-11 w-11' : ''}`}
                    icon={<ArrowUp data-icon="send" size={isMobileComposer ? 18 : 16} strokeWidth={2} aria-hidden="true" />}
                  />
                </div>
              </div>
            </div>

          </div>
        </div>
      </div>

      {!isMobileComposer && (
        <div className="flex min-h-0 flex-[1.3] flex-col items-center overflow-y-auto px-8 pb-8 pt-4">
          {starter}
        </div>
      )}

      <ComposerReferenceDetail mention={referenceDetail} onClose={() => setReferenceDetail(null)} />
      <input key={pickerKey} ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileSelect} />
    </div>
  )
}
