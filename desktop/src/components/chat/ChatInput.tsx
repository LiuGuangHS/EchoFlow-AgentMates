import { AgentProfileControl, type AgentProfileControlHandle } from '@/components/chat/AgentProfileControl'
import { connectionSignal } from '@/api/connectionLifetime'
import { isLeanSlashCommand, isUnsupportedLeanSlashInput } from '@/lib/agentProfile'
import { useSideChatStore } from '@/stores/sideChatStore'
import { openSideChat } from '@/lib/workspace/openSideChat'
import { parseSideQuestionCommand } from './composerUtils'
import { getSessionReferences } from '@/lib/composerMentions'
import { isInlineImageAttachment } from '../../../../src/shared/attachmentReferences'
import { supportsClaudeXHigh } from '../../../../src/shared/runtimeModes'
import { hasWorkflowKeyword } from '../../../../src/utils/workflows/keyword'
import { expandCapabilityPills, hasUploadSource, toWorkspaceReference, withSessionMentions } from './userMessageEdit'
import { isComposerReferenceVisible, isComposerSlashCommandVisible } from '@/lib/composerCapabilityVisibility'
import { useState, useRef, useEffect, useCallback, useMemo, useId } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowUp, CircleAlert, CornerDownRight, Cpu, Feather, Gauge, Globe, ListPlus, Paperclip, Pencil, RotateCw, ShieldCheck, Square, Trash2 } from 'lucide-react'
import { basenameOf } from '@/lib/workspace/types'
import { isReviewReference } from '@/lib/workspace/reviewNote'
import { submitWorkspaceReferences } from '@/lib/workspace/reviewNoteDelivery'
import { useDismissable } from '@/hooks/useDismissable'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useTranslation } from '../../i18n'
import {
  canSendQueuedUserMessage,
  commitFirstDraft,
  hasPendingAskUserQuestion,
  isAccountRuntimeConfirmed,
  isEngineUnresolved,
  listPendingPermissions,
  reconcileFirstDraft,
  requestPhoneAccountRuntime,
  useChatStore,
  usesNativeAgent,
  waitForAccountRuntime,
  type ComposerDraftState,
  type PerSessionState,
  type ComposerReferenceInsertion,
  type QueuedUserMessage,
  type RepositoryLaunchDraftState,
} from '../../stores/chatStore'
import { SETTINGS_TAB_ID, useTabStore } from '../../stores/tabStore'
import { trackComposerDraft } from '../../stores/hiddenSessionRelease'
import { useUIStore } from '../../stores/uiStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { getProviderIntent } from '../../lib/runtimeSelection'
import { isPlaceholderSessionTitle } from '../../lib/sessionTitle'
import { useTeamStore } from '../../stores/teamStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { isTouchH5Document } from '../../lib/touchH5'
import {
  formatWorkspaceReferencePrompt,
  useWorkspaceChatContextStore,
  type WorkspaceChatReference,
} from '../../stores/workspaceChatContextStore'
import { sessionsApi, type CreateSessionRepositoryOptions, type SessionGitInfo } from '../../api/sessions'
import { wsManager } from '../../api/websocket'
import { agentsApi } from '../../api/agents'
import { PermissionModeSelector, type PermissionModeSelectorHandle } from '../controls/PermissionModeSelector'
import { PERMISSION_MODE_LABEL_KEYS, useResolvedPermissionMode } from '../controls/permissionModeState'
import { ModelSelector, type ModelSelectorHandle } from '../controls/ModelSelector'
import type { RuntimeSelection } from '../../types/runtime'
import type { SlashCommandOption } from '../../types/slashCommand'
import { CLAUDE_OFFICIAL_PROVIDER_ID } from '@/constants/openaiOfficialProvider'
import { memberHitContextLimit } from '@/components/agentTeams/agentTeamsModel'
import { AttachmentGallery, useAttachmentEditorFocus, type AttachmentPreview } from './AttachmentGallery'
import { ComposerDropOverlay } from './ComposerDropOverlay'
import { ProjectContextChip } from '@/components/chat/ProjectContextChip'
import { RepositoryLaunchControls, type RepositoryLaunchControlsHandle } from '@/components/chat/RepositoryLaunchControls'
import { ComposerReferenceMenu, type ComposerReferenceMenuHandle } from './ComposerReferenceMenu'
import { ComposerReferenceDetail } from './ComposerReferenceDetail'
import { ComposerTools } from './ComposerTools'
import type { MobileComposerSetting } from './MobileComposerSheet'
import { MobileApprovalDock } from './MobileApprovalDock'
import { insertCapabilityCommand } from './capabilityMenuModel'
import { useCapabilityMenu, useComposerToolFocus } from './useCapabilityMenu'
import { AgentProfileChip } from './AgentProfileChip'
import { useComposerExpertise } from '@/components/expertise/useComposerExpertise'
import type { ExpertiseId } from '../../../../src/shared/expertise'
import { AgentTeamChip } from './AgentTeamChip'
import { ComputerUseEnableDialog } from '@/components/computer-use/ComputerUseEnableDialog'
import { AgentTeamsCostDialog } from '@/components/agentTeams/AgentTeamsCostDialog'
import { withAgentTeamRequest } from '@/lib/agentTeamRequest'
import { recordRecentSkills } from '@/lib/recentSkills'
import { composerReferencesApi, mentionProviderId } from '@/api/composerReferences'
import { useCapabilityCatalogStore } from '@/stores/capabilityCatalogStore'
import type { ComposerReferenceCandidate } from '@/types/composerReference'
import { LocalSlashCommandPanel, type LocalSlashCommandName } from './LocalSlashCommandPanel'
import { getSlashCommandOptionId, SlashCommandMenu } from './SlashCommandMenu'
import { ContextUsageIndicator, type ContextUsageIndicatorHandle } from './ContextUsageIndicator'
import {
  appendAgentSlashCommands,
  buildAgentSlashCommands,
  getLocalizedFallbackCommands,
  filterSlashCommands,
  findSlashTrigger,
  groupSlashCommands,
  isRefusedTeamMemberCommand,
  isTeamMemberSlashCommand,
  mergeSlashCommands,
  PANEL_SLASH_COMMANDS,
  phoneSessionCommandError,
  replaceSlashToken,
  resolveSlashUiAction,
} from './composerUtils'
import { useMobileViewport } from '../../hooks/useMobileViewport'
import { getPhoneWorkspace, watchPhoneFirstSend } from '../../lib/phoneWorkspace'
import { useElementWidth } from '../../hooks/useElementWidth'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import { checkUserMessageBudget, userMessageFrame } from '../../lib/userMessageBudget'
import {
  composerMessageAttachments,
  getDataTransferFiles,
  workspaceReferenceToAttachment,
  type ComposerAttachment,
} from '../../lib/composerAttachments'
import { useComposerFiles } from './useComposerFileDrop'
import { shouldSubmitOnEnter } from './sendShortcut'
import { MentionComposer, type MentionComposerHandle } from './MentionComposer'
import {
  composerReferenceToMention,
  findMentionRanges,
  insertMentionIntoText,
  mentionsEqual,
  type ComposerMention,
  type NewComposerMention,
} from '../../lib/composerMentions'
import type { PermissionMode } from '../../types/settings'
import { getSessionWorkspaceState, getSessionSeedWorkDir } from '../../lib/sessionWorkspace'
import { useSessionStopOffer } from '../../hooks/useSessionStopOffer'
import { useComposerDictation } from '@/features/voiceInput/useComposerDictation'
import { DraftActionButton } from '@/components/chat/DraftActionButton'
import { useComposerDraftActions } from '@/components/chat/useComposerDraftActions'
import { useComposerText } from './useComposerText'
import { useDraftSessionCreation } from '@/components/chat/useDraftSessionCreation'
import { VoiceInputButton } from '@/features/voiceInput/VoiceInputButton'
import { VoiceRecordingBar } from '@/features/voiceInput/VoiceRecordingBar'

type Attachment = ComposerAttachment

export type StarterExpertise = { sessionId: string; ids: readonly ExpertiseId[] }

type ChatInputProps = {
  variant?: 'default' | 'hero'
  compact?: boolean
  sessionId?: string
  visible?: boolean
  onStarterExpertise?: (value?: StarterExpertise) => void
}

const EMPTY_COMPOSER_REFERENCES: ComposerReferenceCandidate[] = []

const EMPTY_WORKSPACE_REFERENCES: WorkspaceChatReference[] = []

const RUNTIME_EFFORT_LEVELS: ReadonlyArray<NonNullable<RuntimeSelection['effortLevel']>> = ['low', 'medium', 'high', 'xhigh', 'max']

function isRuntimeEffortLevel(value: string | undefined): value is NonNullable<RuntimeSelection['effortLevel']> {
  return RUNTIME_EFFORT_LEVELS.some((level) => level === value)
}

function hasBoundEngine(session?: PerSessionState) {
  const engine = session?.antigravity?.state
  return usesNativeAgent(session) || engine === 'active' || engine === 'pending' || engine === 'resume'
}

function canReplaceEmptySession(sessionId: string, session: PerSessionState | undefined) {
  return !getPhoneWorkspace()?.getPendingFirstDraft(sessionId) &&
    session?.chatState === 'idle' && !session.messages.length && !session.streamingText &&
    !session.queuedUserMessages?.length && !hasBoundEngine(session) &&
    !useSessionStore.getState().sessions.some(row => row.id === sessionId && (row.messageCount > 0 || row.archived))
}

/**
 * Both thresholds are the composer column's own width, never "is the workspace
 * panel open". The panel is resizable and the window is not fixed, so its open
 * state says nothing about the width the composer actually got — a maximised
 * window with the panel open leaves the composer wider than a small window
 * with no panel at all, yet the panel-keyed rule sent the wide one to the
 * narrow layout and kept the narrow one wide.
 *
 * The number comes off the shipped toolbar with the longest mode label
 * ("Ask permissions" / 询问权限): the leading group measures 193px and the
 * trailing cluster 361px, which with the 32px round send button needs a 530px
 * column.
 *
 * There used to be a second, wider threshold here that dropped the send
 * button's label before the location went. The send button has no label to
 * drop any more — it is the same 32px circle at every width — so the location
 * is the only thing left that degrades.
 */
const TOOLBAR_LOCATION_MIN_WIDTH = 530

function insertComposerText(value: string, start: number, end: number, { text: token, appendParagraph }: ComposerReferenceInsertion) {
  if (appendParagraph) {
    const next = value ? `${value}\n\n${token}` : token
    return { value: next, cursorPos: next.length }
  }
  const boundedStart = Math.max(0, Math.min(start, value.length))
  const boundedEnd = Math.max(boundedStart, Math.min(end, value.length))
  const before = value.slice(0, boundedStart)
  const after = value.slice(boundedEnd)
  const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : ''
  const trailingSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : ''
  const insertion = `${leadingSpace}${token}${trailingSpace}`

  return {
    value: `${before}${insertion}${after}`,
    cursorPos: before.length + insertion.length,
  }
}

// Metadata-only session labels are editable, but were never part of the
// prompt. Apply the same projection to the main and queued editors.
function composerModelText(editor: MentionComposerHandle | null, text: string, mentions: ComposerMention[]) {
  if (mentions.some(mention => mention.kind === 'session' && mention.modelText === '')) {
    return expandCapabilityPills(text, mentions)
  }
  return editor?.getModelContent() ?? text
}

function queuedEditorDraft(message: QueuedUserMessage) {
  const { text, mentions } = withSessionMentions({
    text: message.composer?.text ?? message.displayContent,
    mentions: message.composer?.mentions,
    sessionReferences: message.sessionReferences ?? [],
    attachments: [],
  })
  return { text, mentions: mentions ?? [] }
}

export function ChatInput(props: ChatInputProps) {
  const activeTabId = useTabStore(state => props.sessionId ?? state.activeTabId)
  // A retained browser tab may get the same ID from another host. Wait for
  // its session before mounting a fresh editor to read that host's draft.
  const sessionOwner = useChatStore(state => activeTabId && state.sessions[activeTabId] ? connectionSignal() : null)
  const [editor, setEditor] = useState(() => ({ owner: connectionSignal(), revision: 0 }))
  if (sessionOwner && sessionOwner !== editor.owner && !isDesktopRuntime() && !getPhoneWorkspace()) {
    setEditor({ owner: sessionOwner, revision: editor.revision + 1 })
  }
  // Only a returned phone draft needs its own team switch. Decide on entry
  // so clearing the draft on send doesn't remount the live editor.
  const retryKey = useMemo(() => {
    if (activeTabId && useChatStore.getState().sessions[activeTabId]?.composerDraft?.phoneFirstTurn) return activeTabId
  }, [activeTabId])
  return <SessionComposer key={retryKey ?? editor.revision} {...props} sessionId={activeTabId ?? undefined} />
}

function SessionComposer({ variant = 'default', compact = false, sessionId, visible = true, onStarterExpertise }: ChatInputProps) {
  const t = useTranslation()
  const isMobileComposer = useMobileViewport() && !isDesktopRuntime()
  // The shell, not the panel inside it: the panel's own `max-w` changes with
  // the layout this measurement picks, which would make the observer chase
  // itself across the threshold. The shell just fills the chat column.
  const [shellRef, shellWidth] = useElementWidth<HTMLDivElement>()
  const { input, setInput, selectedCommand: picked, current: textRef } = useComposerText()
  const [mentions, setMentions] = useState<ComposerMention[]>([])
  const [teamRequested, setTeamRequested] = useState(false)
  const agentTeamRef = useRef(false)
  // Bumped when the + menu installs a skill, so the mention list reloads.
  const [referencesVersion, setReferencesVersion] = useState(0)
  const [referenceDetail, setReferenceDetail] = useState<ComposerMention | null>(null)
  const [referenceOptionId, setReferenceOptionId] = useState<string | undefined>()
  const [referenceState, setReferenceState] = useState<{ context: string, items: ComposerReferenceCandidate[], loading: boolean, error: boolean } | null>(null)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [slashMenuOpen, setSlashMenuOpen] = useState(false)
  const [fileSearchOpen, setFileSearchOpen] = useState(false)
  const [localSlashPanel, setLocalSlashPanel] = useState<LocalSlashCommandName | null>(null)
  const [atFilter, setAtFilter] = useState('')
  const [atCursorPos, setAtCursorPos] = useState(-1)
  const [slashFilter, setSlashFilter] = useState('')
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  const [agentSlashCommands, setAgentSlashCommands] = useState<ReturnType<typeof buildAgentSlashCommands>>([])
  const [memberSlashCommands, setMemberSlashCommands] = useState<{ sessionId: string, commands: SlashCommandOption[] } | null>(null)
  const [memberRuntimeSaving, setMemberRuntimeSaving] = useState(false)
  const [launchReady, setLaunchReady] = useState(true)
  const queuedComposerRef = useRef<MentionComposerHandle>(null)
  const queuedComposingRef = useRef(false)
  const queuedEditTrigger = useRef<string | null>(null)
  const composingRef = useRef(false)
  const composerRef = useRef<MentionComposerHandle>(null)
  const focusAfterTool = useComposerToolFocus(plusMenuOpen, composerRef)
  const composerContainerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const modelSelectorRef = useRef<ModelSelectorHandle>(null)
  const launchControlsRef = useRef<RepositoryLaunchControlsHandle>(null)
  const permissionSelectorRef = useRef<PermissionModeSelectorHandle>(null)
  const contextUsageRef = useRef<ContextUsageIndicatorHandle>(null)
  const agentProfileRef = useRef<AgentProfileControlHandle>(null)
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const fileSearchRef = useRef<ComposerReferenceMenuHandle>(null)
  const slashItemRefs = useRef<(HTMLElement | null)[]>([])
  const slashMenuId = useId()
  const referenceMenuId = useId()
  const queuedListId = useId()
  const failedQuestionErrorId = useId()
  const previousActiveTabIdRef = useRef<string | null>(null)
  // The chat on screen right now, for work that outlasts the click that began it.
  const currentChatRef = useRef<string | null>(null)
  const inputRevision = useRef(0)
  const mentionsRef = useRef(mentions)
  const attachmentsRef = useRef(attachments)
  const phoneRetryRef = useRef<AbortController | null>(null)
  const setComposerInput = useCallback((value: string, nextMentions?: ComposerMention[], command?: typeof picked | null) => {
    inputRevision.current++
    setInput(value, command)
    if (nextMentions !== undefined) {
      mentionsRef.current = nextMentions
      setMentions(nextMentions)
    }
  }, [setInput])
  const setComposerAttachments = useCallback((value: Attachment[] | ((previous: Attachment[]) => Attachment[])) => {
    const next = typeof value === 'function' ? value(attachmentsRef.current) : value
    attachmentsRef.current = next
    setAttachments(next)
  }, [])
  const {
    sendMessage,
    clearComposerPrefill,
    clearComposerInsertion,
    queueUserMessage,
    setQueuedUserMessageEdit,
    updateQueuedUserMessage,
    removeQueuedUserMessage,
    sendQueuedUserMessage,
    setPreparingTurn,
    dismissPromptSuggestion,
  } = useChatStore(useShallow((s) => ({
    sendMessage: s.sendMessage,
    clearComposerPrefill: s.clearComposerPrefill,
    clearComposerInsertion: s.clearComposerInsertion,
    queueUserMessage: s.queueUserMessage,
    setQueuedUserMessageEdit: s.setQueuedUserMessageEdit,
    updateQueuedUserMessage: s.updateQueuedUserMessage,
    removeQueuedUserMessage: s.removeQueuedUserMessage,
    sendQueuedUserMessage: s.sendQueuedUserMessage,
    setPreparingTurn: s.setPreparingTurn,
    dismissPromptSuggestion: s.dismissPromptSuggestion,
  })))
  const activeTabId = sessionId ?? null
  const { createSession, creationDialog } = useDraftSessionCreation(visible ? activeTabId : null)
  const workspace = getPhoneWorkspace()
  // A browser or phone editor can unmount after another host reuses its ID.
  // Electron keeps its local editor when it rediscovers the sidecar.
  const [editorHost] = useState(() => ({
    workspace, signal: workspace || !isDesktopRuntime() ? connectionSignal() : undefined,
  }))
  const ownsEditor = useCallback(() => !editorHost.signal?.aborted &&
    getPhoneWorkspace() === editorHost.workspace, [editorHost])
  currentChatRef.current = activeTabId
  const activeTabType = useTabStore((s) =>
    s.tabs.find((tab) => tab.sessionId === activeTabId)?.type,
  )
  const sessionState = useChatStore((s) => activeTabId ? s.sessions[activeTabId] : undefined)
  const launchTransitioning = !!(sessionState?.isPreparingTurn || sessionState?.isSwitchingProject)
  const repositoryLaunchDraft = sessionState?.repositoryLaunchDraft
  const launchWorkDir = repositoryLaunchDraft?.workDir ?? ''
  const launchBranch = repositoryLaunchDraft?.branch ?? null
  const launchBranchAutomatic = repositoryLaunchDraft?.branchAutomatic ?? false
  const launchUseWorktree = repositoryLaunchDraft?.useWorktree ?? false
  const chatState = sessionState?.chatState ?? 'idle'
  // While a question is waiting, the card is the only way to reach the model: it
  // is blocked inside the AskUserQuestion tool call, so a message typed here
  // would sit in the queue until the question resolves — and reading that as
  // "I already replied" is how questions get abandoned.
  const questionPending = useChatStore((s) =>
    activeTabId ? hasPendingAskUserQuestion(s.sessions[activeTabId]) : false)
  const slashCommands = sessionState?.slashCommands ?? []
  const composerPrefill = sessionState?.composerPrefill ?? null
  const composerInsertion = sessionState?.composerInsertion ?? null
  const queuedUserMessages = sessionState?.queuedUserMessages ?? []
  const queuedEdit = sessionState?.queuedEdit
  const promptSuggestion = sessionState?.promptSuggestion ?? null
  const nextPromptSuggestionsEnabled = useSettingsStore((state) => state.nextPromptSuggestionsEnabled)
  const runtimeSelection = useSessionRuntimeStore((state) =>
    activeTabId ? state.selections[activeTabId] : undefined,
  )
  const currentModel = useSettingsStore((state) => state.currentModel)
  const chatSendBehavior = useSettingsStore((state) => state.chatSendBehavior)
  const runtimeSelectionKey = runtimeSelection
    ? `${runtimeSelection.providerId ?? 'official'}:${runtimeSelection.modelId}:${runtimeSelection.effortLevel ?? 'auto'}`
    : undefined
  const runtimeModelLabel = runtimeSelection?.modelId ?? currentModel?.name ?? currentModel?.id
  const sideChat = useSideChatStore(state => activeTabId ? state.entries[activeTabId] : undefined)
  const failedQuestion = useSideChatStore(state => state.failedQuestions.find(item => item.sessionId === activeTabId))
  const dismissFailedQuestion = () => useSideChatStore.setState(state => ({
    failedQuestions: state.failedQuestions.filter(item => item !== failedQuestion),
  }))
  const listedSession = useSessionStore((state) => activeTabId ? state.sessions.find((session) => session.id === activeTabId) ?? null : null)
  const activeSession = listedSession ?? (sideChat ? { ...sideChat, id: sideChat.sessionId, workDirExists: true, workspaceState: 'available' as const, messageCount: 1, projectRoot: sideChat.workDir } : null)
  const isLean = listedSession?.agentProfile === 'lean'
  const loadedMessageCount = sessionState?.messages?.length ?? 0
  const messageCount = Math.max(loadedMessageCount, activeSession?.messageCount ?? 0)
  const memberInfo = useTeamStore((s) => activeTabId ? s.getMemberBySessionId(activeTabId) : null)
  const [sessionGitInfo, setSessionGitInfo] = useState<{ sessionId: string, info: SessionGitInfo } | null>(null)
  const gitInfo = sessionGitInfo?.sessionId === activeTabId ? sessionGitInfo.info : null
  const workspaceReferences = useWorkspaceChatContextStore(
    (s) => activeTabId ? s.referencesBySession[activeTabId] ?? EMPTY_WORKSPACE_REFERENCES : EMPTY_WORKSPACE_REFERENCES,
  )
  const addWorkspaceReference = useWorkspaceChatContextStore((s) => s.addReference)
  const removeWorkspaceReference = useWorkspaceChatContextStore((s) => s.removeReference)
  const clearWorkspaceReferences = useWorkspaceChatContextStore((s) => s.clearReferences)
  const updateRepositoryLaunchDraft = useCallback((
    update: (current: RepositoryLaunchDraftState) => RepositoryLaunchDraftState,
  ) => {
    if (!activeTabId) return
    const chatStore = useChatStore.getState()
    const session = chatStore.sessions[activeTabId]
    if (!session || session.isSwitchingProject || hasBoundEngine(session)) return
    const current = session.repositoryLaunchDraft ?? {
      workDir: '',
      branch: null,
      useWorktree: false,
    }
    chatStore.setRepositoryLaunchDraft(activeTabId, update(current))
  }, [activeTabId])
  const setLaunchBranch = useCallback((branch: string | null) => {
    updateRepositoryLaunchDraft((current) => ({ ...current, branch }))
  }, [updateRepositoryLaunchDraft])
  // The controls are mounted again whenever the user comes back to this chat;
  // keeping whether they chose the branch lets them keep following the checkout.
  const setLaunchBranchAutomatic = useCallback((branchAutomatic: boolean) => {
    if (!activeTabId) return
    const current = useChatStore.getState().sessions[activeTabId]?.repositoryLaunchDraft
    if ((current?.branchAutomatic ?? false) === branchAutomatic) return
    updateRepositoryLaunchDraft((draft) => ({ ...draft, branchAutomatic }))
  }, [activeTabId, updateRepositoryLaunchDraft])
  const setLaunchUseWorktree = useCallback((useWorktree: boolean) => {
    updateRepositoryLaunchDraft((current) => ({ ...current, useWorktree }))
  }, [updateRepositoryLaunchDraft])
  const currentComposerDraft = useCallback((sessionId: string, keepEmpty = false): ComposerDraftState | undefined => {
    const references = useWorkspaceChatContextStore.getState().referencesBySession[sessionId] ?? EMPTY_WORKSPACE_REFERENCES
    if (!keepEmpty && !textRef.current.input && !attachmentsRef.current.length && !agentTeamRef.current && !references.length) return
    const firstTurn = useChatStore.getState().sessions[sessionId]?.composerDraft?.phoneFirstTurn
    return {
      ...textRef.current,
      attachments: attachmentsRef.current,
      mentions: mentionsRef.current,
      agentTeam: agentTeamRef.current,
      // The phone bridge serializes composer drafts. Keep review identity and
      // snapshots in the live session, preserving the existing wire format.
      workspaceReferences: references.some(isReviewReference) && getPhoneWorkspace()
        ? references.map(({ source, snapshot, oldPath, version, ...ref }) => ref)
        : references,
      ...(firstTurn && { phoneFirstTurn: { ...firstTurn, team: agentTeamRef.current } }),
    }
  }, [textRef])
  const saveComposerDraft = useCallback((sessionId: string) => {
    if (!ownsEditor()) return
    const draft = currentComposerDraft(sessionId)
    const chatStore = useChatStore.getState()
    if (draft) chatStore.setComposerDraft(sessionId, draft)
    else chatStore.clearComposerDraft(sessionId)
  }, [currentComposerDraft, ownsEditor])

  const isMemberSession = !!memberInfo || activeTabType === 'subagent'
  // A desktop team member runs in its own CLI. That CLI's session, not this
  // page's tab id, answers for the member's commands, context and model. A
  // SubAgent run, or a member without a CLI of its own, has none of them.
  const memberCliSessionId = memberInfo?.sessionId ?? null
  const memberModel = memberInfo?.model
  const memberProviderId = memberInfo?.providerId
  const memberEffortLevel = memberInfo?.effortLevel
  const memberRuntimeSelection = useMemo((): RuntimeSelection | null => {
    if (!memberCliSessionId || !memberModel) return null
    return {
      providerId: !memberProviderId || memberProviderId === CLAUDE_OFFICIAL_PROVIDER_ID ? null : memberProviderId,
      modelId: memberModel,
      ...(isRuntimeEffortLevel(memberEffortLevel) ? { effortLevel: memberEffortLevel } : {}),
    }
  }, [memberCliSessionId, memberEffortLevel, memberModel, memberProviderId])
  const memberRuntimeKey = memberRuntimeSelection
    ? `${memberRuntimeSelection.providerId ?? 'official'}:${memberRuntimeSelection.modelId}:${memberRuntimeSelection.effortLevel ?? 'auto'}`
    : undefined
  const memberContextFull = memberInfo?.status === 'error' && memberHitContextLimit(memberInfo)
  const isActive = chatState !== 'idle'
  const resolvedPermissionMode = useResolvedPermissionMode(activeTabId ?? undefined)
  const { kind: stopOffer, stop } = useSessionStopOffer(activeTabId) ?? {}
  const workspaceState = getSessionWorkspaceState(activeSession)
  const isWorkspaceMissing = workspaceState !== 'available'
  // Both composer branches (hero and inline) and the drop handler share this:
  // they used to spell the condition out separately, which is how one branch
  // ends up locked while the other keeps accepting text.
  const engineState = sessionState?.antigravity?.state
  const native = usesNativeAgent(sessionState)
  const deliveryState = sessionState?.nativeDelivery?.state
  // The previous worker's receipt survives a failed resume and can arrive again on a later lookup.
  const unconfirmedNativeResult = sessionState?.nativeAgent?.state === 'failed' &&
    sessionState.nativeAgent.reason === 'history' && (deliveryState === 'accepted' || deliveryState === 'consumed')
  const nativeReady = sessionState?.nativeAgent?.state === 'active' && isDesktopRuntime() &&
    sessionState.connectionState === 'connected' && !sessionState.awaitingReconnectSync
  const retryNativeSelection = sessionState?.nativeAgent?.state === 'failed' && !sessionState.nativeAgent.resume
  const composerDisabled = !ownsEditor() || isWorkspaceMissing || launchTransitioning || questionPending ||
    engineState === 'pending' || engineState === 'resume' || (native && !nativeReady)
  const focusDraftEditor = useAttachmentEditorFocus(
    composerRef, composerContainerRef, !!activeTabId && visible && !composerDisabled, activeTabId,
  )
  // A hidden composer keeps its state but is not where the user is looking, so
  // dictation started in it must not survive the switch.
  const dictation = useComposerDictation({
    composerRef,
    draft: input,
    blocked: composerDisabled || native,
    contextKey: visible ? activeTabId : null,
    // Called from an effect, after this render has declared `handleSubmit`;
    // it is the same path Enter takes, queueing behind a running turn.
    onSubmit: () => { void handleSubmit() },
  })
  // While dictating, the toolbar's controls stay mounted but hidden, and the
  // recording bar takes their row.
  const dictationLive = dictation.phase !== 'idle'
  const hasWorkspaceReferences = !isMemberSession && workspaceReferences.length > 0
  const isHeroComposer = variant === 'hero' && !isMemberSession && !compact
  const resolvedWorkDir = activeSession?.workDir || gitInfo?.workDir || undefined
  const boundEngine = hasBoundEngine(sessionState)
  const agentTeamDisabledReason = boundEngine || engineState === 'failed'
    ? t(native ? 'settings.runtime.native.textOnly' : 'settings.runtime.antigravity.teamUnavailable')
    : undefined
  const showLaunchControls = !workspace?.projectRoot && !boundEngine && !isMemberSession && !sideChat && messageCount === 0
  const {
    isDragActive, dragHandlers, fileInputRef, pickerKey, handleFileSelect,
    openPicker, readFiles, invalidateFiles, onTextEdit, readingFiles, isReadingFiles,
  } = useComposerFiles({
    panelRef,
    owner: !visible || native || isMemberSession || sessionState?.isSwitchingProject ? null : activeTabId,
    project: launchWorkDir || activeSession?.workDir || undefined,
    disabled: !visible || native || isMemberSession || composerDisabled,
    attachments,
    onClose: () => setPlusMenuOpen(false),
    setAttachments: setComposerAttachments,
  })
  const replaceComposerInput = useCallback((text: string, pills: ComposerMention[], command?: typeof picked) => {
    invalidateFiles()
    setComposerInput(text, pills, command ?? null)
  }, [invalidateFiles, setComposerInput])
  const draftActions = useComposerDraftActions({
    editor: composerRef, text: input, mentions, update: replaceComposerInput,
    sessionId: activeTabId ?? null,
    project: launchWorkDir || resolvedWorkDir,
    projectRoot: activeSession?.projectRoot ?? undefined,
    messages: sessionState?.messages,
    isolated: native || isMemberSession || !!sideChat,
    blocked: !visible || composerDisabled || dictationLive || !activeTabId,
    menuOpen: slashMenuOpen || fileSearchOpen || plusMenuOpen || !!localSlashPanel,
  })
  const legacyFirstTurn = sessionState?.composerDraft?.phoneFirstTurn
  const retryingFirstTurn = legacyFirstTurn || (activeTabId && workspace?.getSessionDraft(activeTabId)?.retryFirstSend)
  const sideChatAvailable = !workspace && !native && !isLean && !isMemberSession && (Boolean(sideChat) || messageCount > 0)
  // `useCompactControls` is about room, so it asks the column how wide it is —
  // never "is a side panel open". Until a measurement lands (jsdom, first
  // paint) it defers to the caller's `compact`, which keeps the
  // pre-measurement frame from flashing the wrong layout.
  const fitsAtLeast = (minWidth: number) => shellWidth === null ? !compact : shellWidth >= minWidth
  const useCompactControls = isMobileComposer || !fitsAtLeast(TOOLBAR_LOCATION_MIN_WIDTH)
  const activeLaunchWorkDir = showLaunchControls ? (launchWorkDir || resolvedWorkDir || '') : (resolvedWorkDir || '')
  const expertise = useComposerExpertise({
    enabled: !!activeTabId && visible && !workspace && !isLean && !isMemberSession && !sideChat && !boundEngine,
    sessionId: activeTabId ?? undefined,
    project: listedSession?.projectRoot || activeLaunchWorkDir,
    disabled: launchTransitioning,
    compact: useCompactControls,
  })
  const { selection, selectionForReplacement } = expertise
  const turnExpertise = selection?.ids.length ? selection : undefined
  // The blank session shares this composer’s effective selection, including
  // a one-message edit, without another session read or preference write.
  useEffect(() => {
    onStarterExpertise?.(sessionId && turnExpertise ? { sessionId, ids: turnExpertise.ids } : undefined)
  }, [onStarterExpertise, sessionId, turnExpertise])
  const referenceCwd = activeLaunchWorkDir || resolvedWorkDir || ''
  const referenceProviderId = mentionProviderId(runtimeSelection)
  const localSkills = engineState === 'active' && sessionState?.antigravity?.localSkills === true
  const referenceEngine = boundEngine ? `acp:${sessionState?.runtimeSnapshot?.runId ?? ''}:${localSkills}` : 'default'
  const referenceContext = `${activeTabId ?? ''}\0${referenceCwd}\0${referenceProviderId ?? ''}\0${isLean ? 'lean' : 'standard'}\0${referenceEngine}`
  const referenceCurrent = referenceState?.context === referenceContext ? referenceState : null
  const composerReferences = useMemo(() => (referenceCurrent?.items ?? EMPTY_COMPOSER_REFERENCES).filter(reference => isComposerReferenceVisible(reference) && (!isLean || reference.kind === 'skill')), [referenceCurrent?.items, isLean])
  useEffect(() => {
    let active = true
    if (isMemberSession || native || (boundEngine && !localSkills)) return
    setReferenceState({ context: referenceContext, items: [], loading: true, error: false })
    const request = localSkills
      ? composerReferencesApi.list(referenceCwd || undefined, undefined, undefined, 'antigravity')
      : composerReferencesApi.list(referenceCwd || undefined, referenceProviderId, isLean ? 'lean' : undefined)
    void request.then(data => {
      if (!active) return
      const items = localSkills ? data.skills : [...data.plugins, ...data.skills]
      if (!localSkills) useCapabilityCatalogStore.getState().remember(items)
      setReferenceState({ context: referenceContext, items, loading: false, error: false })
    }).catch(() => {
      if (active) setReferenceState({ context: referenceContext, items: [], loading: false, error: true })
    })
    return () => { active = false }
  }, [native, referenceContext, referenceCwd, referenceProviderId, isLean, isMemberSession, slashMenuOpen, fileSearchOpen, plusMenuOpen, referencesVersion, boundEngine, localSkills])
  useEffect(() => {
    setReferenceDetail(null)
    setReferenceOptionId(undefined)
    setFileSearchOpen(false)
    setSlashMenuOpen(false)
    if (native) {
      setPlusMenuOpen(false)
      setLocalSlashPanel(null)
    }
  }, [referenceContext, native])

  // The run location lives in the toolbar on the wide desktop composer, and it
  // stays there for the whole session: editable while the session is still a
  // draft, read-only once the first message lands. It used to jump from inside
  // the panel to a chip below it at that moment.
  //
  // Deliberately not keyed on `isHeroComposer`: ActiveSession only renders the
  // hero variant while the session is empty, so keying on it moved the location
  // out of the toolbar at the exact moment it was supposed to stay put — the
  // first message swaps the variant and the draft state in the same render.
  // The condition is the composer's width, not its variant — and now literally
  // so. It used to read `compact`, which ActiveSession wires to "is the
  // workspace panel open", so opening the panel dropped the location to a
  // second line on columns with hundreds of pixels to spare.
  const showLocationInToolbar = !useCompactControls && !isMemberSession
  const embedLaunchControlsInToolbar = showLocationInToolbar && showLaunchControls
  const phonePanelError = useCallback((name: string) => {
    if (!workspace) return
    const panel = PANEL_SLASH_COMMANDS.find(command => command.name === name)
    if (panel?.phone === 'standard-session') {
      return phoneSessionCommandError(panel.name, workspace, { sessionId: activeTabId ?? undefined, cwd: referenceCwd })
    }
  }, [workspace, activeTabId, referenceCwd])
  function openLocalPanel(command: LocalSlashCommandName) {
    if (!ownsEditor()) return false
    const message = phonePanelError(command)
    if (message) {
      useUIStore.getState().addToast({ type: 'info', message: t(message) })
      return false
    }
    setLocalSlashPanel(command)
    return true
  }
  const pendingSlashUiAction = !isMemberSession && !boundEngine && input.trim().startsWith('/')
    ? resolveSlashUiAction(input.trim().slice(1), workspace)
    : null
  const hasDraft = input.trim().length > 0 || (!isMemberSession && (attachments.length > 0 || hasWorkspaceReferences))
  const nativeExtras = native && (attachments.length > 0 || hasWorkspaceReferences || mentions.length > 0 || input.trimStart().startsWith('/'))
  const guideLabel = t(hasDraft ? 'chat.pendingMessageGuideDraft' : 'chat.pendingMessageGuideNow')
  const canSubmit = !composerDisabled && !expertise.blocked && engineState !== 'failed' &&
    !nativeExtras && !(native && isActive) &&
    (!showLaunchControls || launchReady || !!pendingSlashUiAction) &&
    hasDraft
  // A wide phone workspace can report a fine pointer and still need touch controls.
  const touchActions = isMobileComposer || !!workspace
  const touchSubmit = touchActions && stopOffer === 'turn' && canSubmit && !retryingFirstTurn
  const touchSubmitLabel = t(pendingSlashUiAction ? 'common.run' : 'chat.queueMessage')
  const composerAttachments = useMemo<AttachmentPreview[]>(
    () => [
      ...attachments,
      ...workspaceReferences.map(workspaceReferenceToAttachment),
    ],
    [attachments, workspaceReferences],
  )
  const slashCommandCount = slashCommands.length

  const restoreReferences = useCallback((id: string, references?: WorkspaceChatReference[]) => {
    // An empty live list means the user already removed these references.
    if (!Array.isArray(references) || useWorkspaceChatContextStore.getState().referencesBySession[id]) return
    for (const reference of references) addWorkspaceReference(id, reference)
  }, [addWorkspaceReference])

  useEffect(() => {
    const previousActiveTabId = previousActiveTabIdRef.current

    if (previousActiveTabId === activeTabId || !ownsEditor()) return

    if (previousActiveTabId) {
      saveComposerDraft(previousActiveTabId)
    }

    const chat = useChatStore.getState()
    const handedOff = activeTabId && workspace?.draftSessionId === activeTabId ? workspace.newDraft : undefined
    const saved = activeTabId ? workspace?.getSessionDraft(activeTabId) : undefined
    // A late unmount can cache the editor from before a native receipt.
    // The pending creation or returned first turn owns the latest revision.
    const recovering = workspace?.durableDrafts && (saved?.pendingCreationId || saved?.retryFirstSend)
    const cached = activeTabId ? chat.sessions[activeTabId]?.composerDraft : undefined
    const nextDraft = recovering ? saved : cached ?? handedOff ?? saved
    const team = nextDraft?.agentTeam ?? nextDraft?.phoneFirstTurn?.team ?? handedOff?.team ?? false
    // A newer project draft can take the device slot while this retry editor
    // is still open. Keep the send restriction with its session.
    if (activeTabId && nextDraft && (handedOff || nextDraft.phoneFirstTurn) && !cached?.phoneFirstTurn) {
      chat.setComposerDraft(activeTabId, { ...nextDraft, phoneFirstTurn: { ...nextDraft.phoneFirstTurn, team } })
    }
    invalidateFiles()
    setComposerInput(nextDraft?.input ?? '', nextDraft?.mentions ?? [], nextDraft?.selectedCommand ?? null)
    setComposerAttachments(nextDraft?.attachments ?? [])
    restoreTeamSelection(team)
    if (activeTabId) restoreReferences(activeTabId, nextDraft?.workspaceReferences)
    setPlusMenuOpen(false)
    setSlashMenuOpen(false)
    setFileSearchOpen(false)
    setLocalSlashPanel(null)
    setSlashFilter('')
    setAtFilter('')
    setAtCursorPos(-1)
    previousActiveTabIdRef.current = activeTabId
  }, [activeTabId, restoreReferences, invalidateFiles, ownsEditor, saveComposerDraft, setComposerAttachments, setComposerInput, workspace])

  const connection = connectionSignal()
  useEffect(() => {
    if (!activeTabId || !ownsEditor()) return
    return trackComposerDraft(activeTabId, () => ownsEditor() && Boolean(currentComposerDraft(activeTabId)))
  }, [activeTabId, connection, currentComposerDraft, ownsEditor])

  // A refusal can arrive after the user has already started another draft.
  // The previous send is also available through the composer's Up history.
  const memberDraft = memberInfo ? sessionState?.composerDraft : null
  useEffect(() => {
    if (memberDraft && !textRef.current.input) {
      setComposerInput(memberDraft.input, memberDraft.mentions ?? [], null)
    }
  }, [memberDraft, setComposerInput])

  useEffect(() => {
    return () => {
      const currentActiveTabId = previousActiveTabIdRef.current
      if (currentActiveTabId) saveComposerDraft(currentActiveTabId)
    }
  }, [saveComposerDraft])

  useEffect(() => {
    if (visible) composerRef.current?.focus()
  }, [activeTabId, visible])

  useEffect(() => {
    queuedComposingRef.current = false
    const trigger = queuedEditTrigger.current
    queuedEditTrigger.current = null
    if (!visible || !activeTabId) return
    const edit = useChatStore.getState().sessions[activeTabId]?.queuedEdit
    if (!edit) {
      if (trigger && document.activeElement === document.body) document.getElementById(trigger)?.focus()
      return
    }
    queuedEditTrigger.current = `${queuedListId}-${edit.id}-edit`
    queuedComposerRef.current?.focus()
    queuedComposerRef.current?.setSelectionOffsets(edit.text.length)
  }, [activeTabId, queuedEdit?.id, queuedListId, visible])

  useEffect(() => {
    if (visible) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && panelRef.current?.contains(focused)) focused.blur()
  }, [visible])

  useEffect(() => {
    if (!activeTabId || deliveryState !== 'not_sent') return
    const draft = useChatStore.getState().sessions[activeTabId]?.composerDraft
    if (!draft) return
    // A mounted editor can be newer than the draft saved on tab switch.
    if (textRef.current.input || attachmentsRef.current.length || mentionsRef.current.length) {
      saveComposerDraft(activeTabId)
    } else {
      setComposerInput(draft.input, draft.mentions ?? [], draft.selectedCommand ?? null)
      setComposerAttachments(draft.attachments)
    }
  }, [activeTabId, deliveryState, saveComposerDraft, setComposerInput, setComposerAttachments])

  useEffect(() => {
    if (!composerPrefill || !activeTabId || !ownsEditor()) return
    if (useChatStore.getState().sessions[activeTabId]?.composerPrefill !== composerPrefill) return
    // Recovery may finish before this editor mounts with a newer saved draft.
    // A typed slash line and a menu pick can have identical text. Only refresh
    // same-text files when both drafts also agree on the recorded selection.
    if (!composerPrefill.mode) {
      const current = currentComposerDraft(activeTabId)
      if (current && (current.input !== composerPrefill.text ||
          current.selectedCommand?.kind !== composerPrefill.selectedCommand?.kind ||
          current.selectedCommand?.name !== composerPrefill.selectedCommand?.name || current.mentions?.length ||
          current.attachments.length || current.workspaceReferences?.length || current.agentTeam)) return
    }

    const uploads: Attachment[] = []
    const references: WorkspaceChatReference[] = []
    for (const [index, attachment] of (composerPrefill.attachments ?? []).entries()) {
      const id = `composer-prefill-${composerPrefill.nonce}-${index}`
      const reference = toWorkspaceReference(attachment, id, composerPrefill.mode === undefined)
      if (reference) {
        references.push(reference)
        continue
      }
      if (!hasUploadSource(attachment)) continue
      uploads.push({
        id,
        name: attachment.name,
        type: attachment.type,
        mimeType: attachment.mimeType,
        path: attachment.path,
        previewUrl: attachment.type === 'image' ? attachment.data : undefined,
        data: attachment.data,
        isDirectory: attachment.isDirectory,
        lineStart: attachment.lineStart,
        lineEnd: attachment.lineEnd,
        diffSide: attachment.diffSide,
        hunkId: attachment.hunkId,
        note: attachment.note,
        quote: attachment.quote,
      })
    }

    if (composerPrefill.mode === 'append') {
      setComposerAttachments((previous) => [...previous, ...uploads])
    } else {
      // The draft's structured pills travel with its projected text; restoring
      // both keeps @-file references as pills instead of demoting them to
      // literal `@"path"` text.
      const restored = withSessionMentions({
        text: composerPrefill.text,
        mentions: composerPrefill.mentions,
        sessionReferences: composerPrefill.sessionReferences ?? [],
        attachments: [],
      })
      replaceComposerInput(restored.text, restored.mentions ?? [], composerPrefill.selectedCommand)
      setComposerAttachments(uploads)
      restoreTeamSelection(composerPrefill.agentTeam)
      clearWorkspaceReferences(activeTabId)
    }
    for (const reference of references) addWorkspaceReference(activeTabId, reference)
    setPlusMenuOpen(false)
    setSlashMenuOpen(false)
    setFileSearchOpen(false)
    setSlashFilter('')
    setAtFilter('')
    setAtCursorPos(-1)

    const focused = document.activeElement
    requestAnimationFrame(() => {
      if (currentChatRef.current !== activeTabId ||
          (document.activeElement !== focused && document.activeElement !== document.body)) return
      if (!composerRef.current?.hasFocus()) focusDraftEditor()
      if (composerPrefill.mode !== 'append') {
        composerRef.current?.setSelectionOffsets(composerPrefill.text.length)
      }
    })
    clearComposerPrefill(activeTabId, composerPrefill.nonce)
  }, [
    activeTabId,
    addWorkspaceReference,
    clearComposerPrefill,
    clearWorkspaceReferences,
    composerPrefill,
    currentComposerDraft,
    ownsEditor,
    input,
    teamRequested,
    attachments.length,
    hasWorkspaceReferences,
    replaceComposerInput,
    setComposerAttachments,
    focusDraftEditor,
  ])

  useEffect(() => {
    if (!composerInsertion || !activeTabId || isMemberSession || !ownsEditor()) return
    if (useChatStore.getState().sessions[activeTabId]?.composerInsertion !== composerInsertion) return

    const currentInput = textRef.current.input
    const offsets = composerRef.current?.getSelectionOffsets()
    const start = offsets?.start ?? currentInput.length
    const end = offsets?.end ?? start
    const next = insertComposerText(currentInput, start, end, composerInsertion)

    if (composerInsertion.reference) {
      addWorkspaceReference(activeTabId, composerInsertion.reference)
    }
    setComposerInput(next.value)
    setFileSearchOpen(false)
    setSlashMenuOpen(false)
    setAtFilter('')
    setAtCursorPos(-1)
    clearComposerInsertion(activeTabId, composerInsertion.nonce)

    requestAnimationFrame(() => {
      if (visible) composerRef.current?.focus()
      composerRef.current?.setSelectionOffsets(next.cursorPos)
    })
  }, [
    activeTabId,
    addWorkspaceReference,
    clearComposerInsertion,
    composerInsertion,
    ownsEditor,
    visible,
    isMemberSession,
    setComposerInput,
  ])

  const refreshGitInfo = useCallback(() => {
    if (!activeTabId || isMemberSession || workspace?.projectRoot) {
      setSessionGitInfo(null)
      return
    }
    sessionsApi.getGitInfo(activeTabId).then(info => {
      if (currentChatRef.current === activeTabId) setSessionGitInfo({ sessionId: activeTabId, info })
    }).catch(() => {
      if (currentChatRef.current === activeTabId) setSessionGitInfo(null)
    })
  }, [activeTabId, isMemberSession, workspace])

  useEffect(() => {
    refreshGitInfo()
  }, [refreshGitInfo])

  useEffect(() => {
    if (!activeTabId || isMemberSession || messageCount === 0) return
    const timeout = setTimeout(refreshGitInfo, chatState === 'idle' ? 0 : 500)
    return () => clearTimeout(timeout)
  }, [activeTabId, chatState, isMemberSession, messageCount, refreshGitInfo, slashCommandCount])

  useEffect(() => {
    if (!isMemberSession) return
    setComposerAttachments([])
    setPlusMenuOpen(false)
    setSlashMenuOpen(false)
    setFileSearchOpen(false)
  }, [isMemberSession, activeTabId])

  useEffect(() => {
    if (!memberCliSessionId) return
    let cancelled = false
    sessionsApi.getSlashCommands(memberCliSessionId)
      .then(({ commands }) => {
        if (!cancelled) setMemberSlashCommands({ sessionId: memberCliSessionId, commands })
      })
      .catch(() => {
        if (!cancelled) setMemberSlashCommands({ sessionId: memberCliSessionId, commands: [] })
      })
    return () => {
      cancelled = true
    }
  }, [memberCliSessionId])

  useEffect(() => {
    if (isMemberSession || native) {
      setAgentSlashCommands([])
      return
    }

    let cancelled = false
    agentsApi.list(resolvedWorkDir)
      .then(({ activeAgents }) => {
        if (cancelled) return
        setAgentSlashCommands(buildAgentSlashCommands(activeAgents))
      })
      .catch(() => {
        if (!cancelled) setAgentSlashCommands([])
      })

    return () => {
      cancelled = true
    }
  }, [native, isMemberSession, resolvedWorkDir])

  useEffect(() => {
    if (!activeTabId || !showLaunchControls) return
    const nextWorkDir = getSessionSeedWorkDir(activeSession) || gitInfo?.workDir || ''
    const chatStore = useChatStore.getState()
    const current = chatStore.sessions[activeTabId]?.repositoryLaunchDraft
    if (current?.workDir === nextWorkDir) return
    const accepted = workspace?.getSessionDraft(activeTabId)?.repository ?? legacyFirstTurn?.repository
    chatStore.setRepositoryLaunchDraft(activeTabId, {
      workDir: nextWorkDir,
      branch: accepted?.worktree ? accepted.branch ?? null : null,
      useWorktree: !!accepted?.worktree,
    })
    setLaunchReady(!nextWorkDir)
  }, [activeSession?.workDir, activeSession?.projectRoot, activeSession?.workspaceState, activeTabId, gitInfo?.workDir, legacyFirstTurn?.repository, showLaunchControls, workspace])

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
    // This menu is looked up by id rather than held in a ref. Returning true
    // when it is absent preserves the original behavior: with no menu in the
    // DOM, an outside press was ignored.
    isExempt: (target) => {
      const menu = document.getElementById(referenceMenuId)
      if (!menu) return true
      return target instanceof Node && menu.contains(target)
    },
  })

  // A lean session's own list already passed the lean runtime rule.
  const listedSlashCommandNames = useMemo(() => new Set(slashCommands.map(command => command.name)), [slashCommands])
  const allSlashCommands = useMemo<SlashCommandOption[]>(() => {
    if (boundEngine) {
      const commands = (sessionState?.runtimeSnapshot?.commands ?? []).filter(command => command.name !== 'btw')
      const local = getLocalizedFallbackCommands(t).filter(command => command.name === 'btw' && sideChatAvailable)
      const skills = composerReferences.filter(item => item.kind === 'skill' && !['btw', 'clear'].includes(item.name) &&
        !commands.some(command => command.name === item.name))
      return [...commands, ...local, ...skills.map(({ name, description, kind }) => ({ name, description, kind }))]
    }
    if (isMemberSession) {
      if (!memberCliSessionId) return []
      // The member's CLI reports its own commands and skills; the fallback keeps
      // `/compact` on offer before that list arrives.
      const listed = memberSlashCommands?.sessionId === memberCliSessionId ? memberSlashCommands.commands : []
      return mergeSlashCommands(listed, getLocalizedFallbackCommands(t))
        .filter(command => isComposerSlashCommandVisible(command) && isTeamMemberSlashCommand(command.name))
    }
    const commands = appendAgentSlashCommands(mergeSlashCommands(slashCommands, getLocalizedFallbackCommands(t, !!workspace)), agentSlashCommands)
    const names = new Set(commands.map(command => command.name.toLowerCase()))
    for (const reference of composerReferences) {
      const name = reference.kind === 'plugin' ? reference.id : reference.name
      if (names.has(name.toLowerCase())) continue
      names.add(name.toLowerCase())
      commands.push({ name, description: reference.description, kind: reference.kind })
    }
    // `/btw` forks the conversation so far; a blank session has none to fork.
    return commands.filter(command =>
      isComposerSlashCommandVisible(command) &&
      (!isLean || isLeanSlashCommand(command, listedSlashCommandNames)) &&
      (sideChatAvailable || command.name !== 'btw') &&
      (!workspace || (!phonePanelError(command.name) && resolveSlashUiAction(command.name, workspace)?.type !== 'unavailable')),
    )
  }, [boundEngine, sessionState?.runtimeSnapshot?.commands, agentSlashCommands, slashCommands, listedSlashCommandNames, composerReferences, sideChatAvailable, isLean, isMemberSession, memberCliSessionId, memberSlashCommands, workspace, phonePanelError, t])

  const filteredCommandGroups = useMemo(() => {
    return groupSlashCommands(filterSlashCommands(allSlashCommands, slashFilter))
  }, [allSlashCommands, slashFilter])

  const filteredCommands = filteredCommandGroups.ordered
  // A member page lists only what its CLI can run, and nothing without one.
  const isSlashMenuVisible = slashMenuOpen && filteredCommands.length > 0
  const isReferenceMenuVisible = !native && !isMemberSession && fileSearchOpen
  // The predicted next prompt only shows on an idle desktop composer with
  // nothing else claiming the empty draft. The touch composer has no Tab key.
  const promptSuggestionGhost =
    !native && nextPromptSuggestionsEnabled && promptSuggestion && chatState === 'idle' && !dictationLive &&
    !isTouchH5Document() && !isMemberSession && !composerDisabled &&
    !isSlashMenuVisible && !isReferenceMenuVisible && !localSlashPanel && !plusMenuOpen &&
    composerAttachments.length === 0 && queuedUserMessages.length === 0
      ? promptSuggestion
      : null

  const exactSlashCommand = useMemo(() => {
    const normalized = slashFilter.trim().toLowerCase()
    if (!normalized) return null
    return filteredCommands.find((command) => command.name.toLowerCase() === normalized) ?? null
  }, [filteredCommands, slashFilter])

  useEffect(() => {
    setSlashSelectedIndex(0)
  }, [slashFilter])

  useEffect(() => {
    const activeItem = slashMenuOpen ? slashItemRefs.current[slashSelectedIndex] : null
    if (activeItem && typeof activeItem.scrollIntoView === 'function') {
      activeItem.scrollIntoView({ block: 'nearest' })
    }
  }, [slashMenuOpen, slashSelectedIndex])

  const detectSlashTrigger = useCallback((value: string, cursorPos: number) => {
    const token = findSlashTrigger(value, cursorPos)
    if (!token) {
      setSlashMenuOpen(false)
      return
    }

    setFileSearchOpen(false)
    setSlashFilter(token.filter)
    setSlashMenuOpen(true)
  }, [])

  // Detect @ trigger (file search). The scan runs on the projected text; an
  // `@` that belongs to an existing mention pill never counts as a trigger.
  const detectAtTrigger = useCallback((value: string, cursorPos: number, currentMentions: ComposerMention[]) => {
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

    if (pos >= 0 && findMentionRanges(value, currentMentions).some((range) => pos >= range.start && pos < range.end)) {
      pos = -1
    }

    if (pos < 0) {
      setFileSearchOpen(false)
      setAtFilter('')
      setAtCursorPos(-1)
      return
    }

    // Extract filter text after @
    const filter = textBeforeCursor.slice(pos + 1)
    setAtFilter(filter)
    setAtCursorPos(pos)
    setSlashMenuOpen(false)
    setFileSearchOpen(true)
  }, [])

  const clearOneTimeExpertise = () => {
    if (activeTabId && sessionState?.composerExpertise) {
      useChatStore.getState().setComposerExpertise(activeTabId)
    }
  }

  const handleComposerChange = (text: string, nextMentions: ComposerMention[]) => {
    draftActions.edited()
    onTextEdit(textRef.current.input, text)
    setComposerInput(text, nextMentions)
    if (!text && !composerAttachments.length) clearOneTimeExpertise()
    if (native) return
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? text.length
    if (isMemberSession) {
      // A command typed here goes to the member's own CLI as is; files and
      // references stay out of member messages.
      if (memberCliSessionId) detectSlashTrigger(text, cursorPos)
      return
    }
    detectSlashTrigger(text, cursorPos)
    detectAtTrigger(text, cursorPos, nextMentions)
  }

  const selectSlashCommand = useCallback((command: string) => {
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
    const option = allSlashCommands.find(item => item.name === command)
    let nextCursor: number
    const reference = (option?.kind === 'skill' || option?.kind === 'plugin')
      ? composerReferences.find(item => item.kind === option.kind && (item.id === command || item.name === command))
      : undefined
    if (reference) {
      const mention = composerReferenceToMention(reference)
      const trigger = findSlashTrigger(input, cursorPos)
      const inserted = insertMentionIntoText(input, mentions, trigger?.slashPos ?? cursorPos, cursorPos, mention)
      setComposerInput(inserted.text, inserted.mentions)
      nextCursor = inserted.cursorPos
    } else {
      const replacement = replaceSlashToken(input, cursorPos, command)
      setComposerInput(replacement.value)
      nextCursor = replacement.cursorPos
    }
    setSlashMenuOpen(false)
    requestAnimationFrame(() => {
      composerRef.current?.focus()
      composerRef.current?.setSelectionOffsets(nextCursor)
    })
  }, [input, mentions, allSlashCommands, composerReferences, setComposerInput])

  const replaceEmptySession = useCallback(async (
    workDir: string,
    repository?: CreateSessionRepositoryOptions,
    signal?: AbortSignal,
  ) => {
    if (!activeTabId) return null
    const oldId = activeTabId
    const owner = connectionSignal()
    const sessionStore = useSessionStore.getState()
    const { deleteSession } = sessionStore
    const { replaceTabSession } = useTabStore.getState()
    const chatStore = useChatStore.getState()
    const {
      disconnectSession,
      connectToSession,
      setComposerDraft,
      setRepositoryLaunchDraft,
    } = chatStore
    let saved = workspace?.getSessionDraft(oldId)
    const revision = inputRevision.current
    const files = attachmentsRef.current
    const current = () => !owner.aborted && getPhoneWorkspace() === workspace &&
      (!workspace || (currentChatRef.current === oldId && inputRevision.current === revision &&
        attachmentsRef.current === files && workspace.getSessionDraft(oldId) === saved)) &&
      canReplaceEmptySession(oldId, useChatStore.getState().sessions[oldId])
    const permissionMode = (saved?.retryFirstSend ? chatStore.sessions[oldId]?.permissionMode : undefined) ??
      sessionStore.sessions.find(session => session.id === oldId)?.permissionMode as PermissionMode | undefined
    const sessionSelection = selectionForReplacement && await selectionForReplacement()
    if (signal?.aborted || !current()) return null
    const createOptions = repository || permissionMode || sessionSelection
      ? {
          ...(sessionSelection && { expertise: sessionSelection }),
          ...(repository ? { repository } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        }
      : undefined
    const newId = await createSession(
      workDir || undefined,
      isLean ? { ...createOptions, agentProfile: 'lean' } : createOptions,
      workspace ? {
        pendingId: saved?.pendingCreationId,
        signal,
        current,
        save: pendingCreationId => {
          // Saving the lookup key replaces the draft object. Only this write
          // may advance the snapshot owned by the pending creation.
          const editor = currentComposerDraft(oldId, !!pendingCreationId)
          saved = workspace.saveSessionDraft(oldId, editor && { ...editor, pendingCreationId })
        },
      } : undefined,
    )
    if (!newId || owner.aborted || getPhoneWorkspace() !== workspace) return null
    // A list refresh can expose the new id to another tab before createSession returns.
    const { tabs, activeTabId: selectedId } = useTabStore.getState()
    const chats = useChatStore.getState().sessions
    const replacement = useSessionStore.getState().sessions.find(row => row.id === newId)
    const context = useWorkspaceChatContextStore.getState()
    const unused = !chats[newId] && !workspace?.hasSessionDraft(newId) && !tabs.some(tab => tab.sessionId === newId) &&
      !context.referencesBySession[newId]?.length && !context.reviewNotesBySession[newId]?.length &&
      replacement?.messageCount === 0 && !replacement.archived && isPlaceholderSessionTitle(replacement.title)
    const origin = chats[oldId]
    const stillPreparing = repository ? origin?.isPreparingTurn : origin?.isSwitchingProject
    const shouldReplace = unused && stillPreparing && !signal?.aborted && current()
    // createSession selected its result even if the user moved to a different chat.
    if ((!shouldReplace || selectedId !== oldId) && useSessionStore.getState().activeSessionId === newId) {
      const selected = tabs.find(tab => tab.sessionId === selectedId)
      sessionStore.setActiveSession(selected?.type === 'session' ? selected.sessionId : null)
    }
    if (!shouldReplace) {
      if (unused) deleteSession(newId, 'placeholder').catch(() => {})
      return null
    }
    // The editor may now belong to a different tab.
    const draft = currentChatRef.current === oldId
      ? currentComposerDraft(oldId)
      : useChatStore.getState().sessions[oldId]?.composerDraft
    // A folder pick starts a different project. Keep its predecessor open
    // when it owns review comments whose paths only make sense there.
    const keepReview = !repository && !!context.reviewNotesBySession[oldId]?.length
    if (draft) {
      let next = draft.phoneFirstTurn
        ? { ...draft, phoneFirstTurn: { team: draft.phoneFirstTurn.team, repository } }
        : draft
      if (!repository && draft.selectedCommand) next = { ...next, selectedCommand: undefined }
      if (keepReview) next = { ...next, workspaceReferences: context.referencesBySession[oldId]?.filter(ref => !isReviewReference(ref)) }
      setComposerDraft(newId, next)
      // The editor's unmount save must not recreate the old placeholder.
      if (!keepReview && previousActiveTabIdRef.current === oldId) previousActiveTabIdRef.current = null
      if (draft.phoneFirstTurn && workspace?.draftSessionId === oldId && workspace.newDraft) {
        workspace.saveNewDraft({ ...workspace.newDraft, ...next, workDir }, workspace.newDraft.origin, newId)
      } else {
        workspace?.moveSessionDraft(oldId, newId, next, repository)
      }
    } else if (saved?.pendingCreationId) {
      // A folder-only change can own just the lookup key, with no editor to move.
      workspace?.saveSessionDraft(oldId)
    }
    if (origin?.composerExpertise) chatStore.setComposerExpertise(newId, origin.composerExpertise)
    // The server has already applied a requested branch/worktree. A retry
    // must use that checkout, while a folder pick starts a fresh selection.
    if (!repository) {
      setRepositoryLaunchDraft(newId, { workDir, branch: null, useWorktree: false })
    }
    if (keepReview) {
      if (selectedId === oldId) useTabStore.getState().openTab(newId, replacement.title)
      connectToSession(newId)
      return newId
    }
    context.moveReferences(oldId, newId)
    useSessionRuntimeStore.getState().moveSelection(oldId, newId)
    disconnectSession(oldId)
    replaceTabSession(oldId, newId)
    connectToSession(newId)
    deleteSession(oldId, 'placeholder').catch(() => {})
    return newId
  }, [activeTabId, createSession, currentComposerDraft, isLean, selectionForReplacement, workspace])

  const handleLaunchWorkDirChange = useCallback(async (newWorkDir: string) => {
    if (!activeTabId || expertise.blocked || !ownsEditor()) return
    const chat = useChatStore.getState()
    const current = chat.sessions[activeTabId]
    if (current?.isSwitchingProject || current?.isPreparingTurn || !canReplaceEmptySession(activeTabId, current)) return

    const owner = connectionSignal()
    const launch = workspace ? watchPhoneFirstSend() : null
    phoneRetryRef.current = launch
    chat.setSwitchingProject(activeTabId, true)
    try {
      await replaceEmptySession(newWorkDir, undefined, launch?.signal)
    } catch (error) {
      if (owner.aborted || getPhoneWorkspace() !== workspace || launch?.signal.aborted) return
      useUIStore.getState().addToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('empty.failedToCreate'),
      })
    } finally {
      if (phoneRetryRef.current === launch) phoneRetryRef.current = null
      launch?.abort()
      if (!owner.aborted && getPhoneWorkspace() === workspace) chat.setSwitchingProject(activeTabId, false)
    }
  }, [activeTabId, expertise.blocked, ownsEditor, replaceEmptySession, t, workspace])

  // A roster update can retire this editor in the same turn as a key press.
  // Check before the chat store adds a pending row and the editor clears its draft.
  const memberExecutionChanged = () => {
    if (!activeTabId || !memberInfo) return activeTabType === 'team-member'
    const teams = useTeamStore.getState()
    return teams.getMemberWriteAccess(activeTabId) !== 'current' ||
      teams.getMemberBySessionId(activeTabId)?.sessionId !== memberInfo.sessionId
  }

  const handleSubmit = async (guideId?: string) => {
    // Belt and braces: the composer is disabled too, but every send path (Enter,
    // slash-Enter, programmatic) funnels through here.
    if (composerDisabled || phoneRetryRef.current || !ownsEditor() || isReadingFiles() || expertise.blocked || engineState === 'failed' ||
        memberExecutionChanged() || nativeExtras || (native && (isActive || guideId))) return
    if (workspace && (textRef.current.input !== input || mentionsRef.current !== mentions || attachmentsRef.current !== attachments)) return
    if (sessionState?.composerExpertise?.ids.length && !turnExpertise) {
      useUIStore.getState().addToast({ type: 'info', message: t('expertise.unavailable') })
      return
    }
    if (pendingSlashUiAction?.type === 'unavailable') {
      useUIStore.getState().addToast({ type: 'info', message: t(pendingSlashUiAction.message) })
      return
    }
    const phoneDraft = activeTabId && workspace?.draftSessionId === activeTabId ? workspace.newDraft : undefined
    const owner = connectionSignal()
    const ownsConnection = () => !owner.aborted && getPhoneWorkspace() === workspace
    draftActions.edited()
    const text = input.trim()
    if (boundEngine && mentions.some(mention => (mention.kind === 'skill' || mention.kind === 'plugin') &&
        !composerReferences.some(item => item.kind === mention.kind && item.id === mention.id))) {
      useUIStore.getState().addToast({ type: 'info', message: t('settings.runtime.antigravity.commandUnavailable') })
      return
    }
    if (boundEngine && /^\/[\p{L}\p{N}_-][\p{L}\p{N}_.:-]*(?:\s|$)/u.test(text) && text !== '/clear' &&
        !allSlashCommands.some(command => command.name === text.split(/\s/, 1)[0]?.slice(1))) {
      useUIStore.getState().addToast({ type: 'info', message: t('settings.runtime.antigravity.commandUnavailable') })
      return
    }
    if (!native && isLean && resolvedPermissionMode === 'plan') {
      useUIStore.getState().addToast({ type: 'info', message: t('agentProfile.planUnavailable') })
      return
    }
    // `/btw` becomes a side chat here, before any runtime sees it, and lean
    // offers none — so no listed command of that name can make it available.
    if (isLean && (parseSideQuestionCommand(text) !== null || isUnsupportedLeanSlashInput(text, slashCommands.concat(allSlashCommands), listedSlashCommandNames))) {
      useUIStore.getState().addToast({ type: 'info', message: t('agentProfile.commandUnavailable') })
      return
    }
    if ((!text && ((!attachments.length && !hasWorkspaceReferences) || isMemberSession)) || isWorkspaceMissing) return
    // The server would refuse these for a member; a refused send would sit in
    // the conversation as a message that never goes out. Say why and keep the
    // draft instead.
    if (isMemberSession && isRefusedTeamMemberCommand(text)) {
      useUIStore.getState().addToast({ type: 'info', message: t('teams.memberCommandUnsupported') })
      return
    }

    // Immediate local command: never enter the main turn, launch flow or queue.
    const sideQuestion = !isMemberSession ? parseSideQuestionCommand(text) : null
    if (sideQuestion !== null && activeTabId) {
      if (textRef.current.input !== input) return
      if (sideQuestion && !checkUserMessageBudget(userMessageFrame(sideQuestion))) return
      const draft = { sessionId: activeTabId, input, mentions }
      replaceComposerInput('', [])
      const revision = inputRevision.current
      saveComposerDraft(activeTabId)
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      const tab = await openSideChat(sideChat?.parentSessionId ?? activeTabId, { question: sideQuestion || undefined, submit: true })
      if (tab || owner.aborted) return
      // The editor may now hold another draft, including an intentional
      // empty one. Only the untouched source can take the command back.
      if (currentChatRef.current === activeTabId && composerRef.current && inputRevision.current === revision &&
          attachmentsRef.current === attachments && !composingRef.current) {
        replaceComposerInput(draft.input, draft.mentions)
      } else if (useChatStore.getState().sessions[activeTabId]) {
        useSideChatStore.setState(state => ({ failedQuestions: [...state.failedQuestions, draft] }))
      }
      return
    }

    if (pendingSlashUiAction?.type === 'panel') {
      if (!openLocalPanel(pendingSlashUiAction.command)) return
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (pendingSlashUiAction?.type === 'settings') {
      useUIStore.getState().setPendingSettingsTab(pendingSlashUiAction.tab)
      useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (pendingSlashUiAction?.type === 'model') {
      modelSelectorRef.current?.open()
      replaceComposerInput('', [])
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setPlusMenuOpen(false)
      return
    }

    if (showLaunchControls && (!launchReady || launchTransitioning)) return

    const workspaceReferencePrompt = !isMemberSession
      ? formatWorkspaceReferencePrompt(workspaceReferences)
      : ''
    // Inline @-mentions travel as the `@"absolute path"` text the CLI already
    // parses. Serialized from the live document — only the doc knows which
    // `@label` is a pill and which is literal text the user typed.
    const sessionReferences = getSessionReferences(input, mentions)
    // Only an actionable keyword in the user's own draft may opt in. Never
    // scan the assembled prompt, which can include code, quotes and files.
    const ultracode = !boundEngine && !isMemberSession && !isLean &&
      useSettingsStore.getState().workflowKeywordTriggerEnabled &&
      hasWorkflowKeyword(input) &&
      (!runtimeSelection || runtimeSelection.providerId === null) &&
      supportsClaudeXHigh(runtimeSelection?.modelId ?? currentModel?.id ?? '')
    const serializedText = composerModelText(composerRef.current, input, mentions).trim()
    if (!serializedText && !attachments.length && !hasWorkspaceReferences) return
    const slash = boundEngine && serializedText.startsWith('/') ? serializedText.split(/\s/, 1)[0]!.slice(1) : ''
    const skill = slash && allSlashCommands.find(command => command.name === slash)?.kind === 'skill'
      ? composerReferences.find(item => item.kind === 'skill' && item.name === slash) : undefined
    const prompt = skill ? skill.modelText + serializedText.slice(slash.length + 1) : serializedText
    // Agent Team armed in the + menu: the model gets the team instruction, the
    // bubble keeps what the user typed.
    const sendAsTeam = agentTeamArmed && !isMemberSession
    const context = sendAsTeam ? withAgentTeamRequest(workspaceReferencePrompt) : workspaceReferencePrompt
    const contentForModel = [context, prompt].filter(Boolean).join('\n\n')
    const prefix = context ? context + '\n\n' : ''
    const selectedCommand = picked && !sendAsTeam && !isMemberSession && !isLean && !boundEngine && !native
      ? { ...picked, ...(prefix && { contextLength: prefix.length }) }
      : undefined
    const { payload, displayAttachments } = composerMessageAttachments(attachments, workspaceReferences, selectedCommand)
    if (engineState === 'active' && !sessionState?.antigravity?.image && payload.some(isInlineImageAttachment)) {
      useUIStore.getState().addToast({ type: 'info', message: t('settings.runtime.antigravity.imageUnsupported') })
      return
    }
    if (sendAsTeam && (agentTeamDisabledReason || isLean || !useSettingsStore.getState().agentTeamsEnabled)) {
      useUIStore.getState().addToast({
        type: 'info', message: agentTeamDisabledReason ?? t(isLean ? 'agentProfile.commandUnavailable' : 'chat.capabilities.teamsDisabled'),
      })
      return
    }
    const displayContent = text || (
      workspaceReferences.length > 0
        ? t('chat.contextReferencesOnly', { count: workspaceReferences.length })
        : ''
    )
    if (!isMemberSession && !checkUserMessageBudget(userMessageFrame(
      contentForModel, payload, sessionReferences, ultracode, turnExpertise, selectedCommand,
    ))) return

    const submittedDraft = workspace?.getSessionDraft(activeTabId!)
    const retry = submittedDraft?.retryFirstSend || legacyFirstTurn
    const submittedProject = getSessionSeedWorkDir(activeSession)
    if (showLaunchControls && workspaceReferences.some(isReviewReference) && submittedProject && activeLaunchWorkDir !== submittedProject) {
      useUIStore.getState().addToast({ type: 'warning', message: t('workspace.review.note.switchProject') })
      return
    }
    let targetSessionId = activeTabId!
    if (retry && (isActive || guideId || !wsManager.isSynchronized(targetSessionId))) {
      useUIStore.getState().addToast({ type: 'error', message: t('chat.antigravity.sendFailed') })
      return
    }
    // A chat can wait a long time for its first message, and the server switches
    // the checkout to any launch branch that is not the current one. A branch the
    // controls chose on their own is decided again now, against the checkout as it
    // is, so a stale choice cannot put the repository back where it was.
    if (showLaunchControls && activeLaunchWorkDir && launchBranch) {
      const placeholderSessionId = targetSessionId
      const current = useChatStore.getState().sessions[placeholderSessionId]
      if (current?.isSwitchingProject || current?.isPreparingTurn) return
      const launch = workspace ? watchPhoneFirstSend() : null
      if (retry) phoneRetryRef.current = launch
      const unsubscribe = retry && launch && wsManager.onConnectionState(placeholderSessionId, state => {
        if (state !== 'connected') launch.abort()
      })
      const controls = launchControlsRef.current
      setPreparingTurn(placeholderSessionId, true)
      try {
        const resolvedLaunchBranch = controls ? await controls.resolveLaunchBranch() : launchBranch
        const origin = useChatStore.getState().sessions[placeholderSessionId]
        if (!ownsConnection() || !origin?.isPreparingTurn ||
            hasBoundEngine(origin) || isEngineUnresolved(origin) || launch?.signal.aborted) return
        if (workspace?.getSessionDraft(placeholderSessionId) !== submittedDraft ||
            (phoneDraft && workspace?.newDraft !== phoneDraft)) return
        if (retry && (!wsManager.isSynchronized(placeholderSessionId) || agentTeamRef.current !== sendAsTeam)) return
        // Creation already accepted these options. Missing Git info must not
        // cause another session or worktree to be created on every retry.
        const prepared = submittedDraft?.repository ?? legacyFirstTurn?.repository
        const needsLaunch = prepared
          ? (!launchBranchAutomatic && resolvedLaunchBranch !== prepared.branch) ||
            launchUseWorktree !== Boolean(prepared.worktree)
          : launchUseWorktree || resolvedLaunchBranch !== gitInfo?.branch
        if (resolvedLaunchBranch && needsLaunch) {
          if (!canReplaceEmptySession(placeholderSessionId, origin)) return
          const newSessionId = await replaceEmptySession(activeLaunchWorkDir, {
            branch: resolvedLaunchBranch,
            worktree: launchUseWorktree,
          }, launch?.signal)
          if (!newSessionId) return
          targetSessionId = newSessionId
          // A returned draft needs a new explicit send on its new checkout.
          if (retry) return
          if (launch) {
            setPreparingTurn(newSessionId, true)
            const opened = await wsManager.waitForInitialOpen(newSessionId, launch.signal)
            if (!ownsConnection()) return
            if (!opened || launch.signal.aborted || !wsManager.isSynchronized(newSessionId)) {
              useUIStore.getState().addToast({ type: 'error', message: t('chat.antigravity.sendFailed') })
              return
            }
          }
        }
      } catch (error) {
        if (!ownsConnection() || launch?.signal.aborted) return
        useUIStore.getState().addToast({
          type: 'error',
          message: error instanceof Error ? error.message : t('empty.failedToCreate'),
        })
        return
      } finally {
        unsubscribe?.()
        if (phoneRetryRef.current === launch) phoneRetryRef.current = null
        launch?.abort()
        if (ownsConnection() && (workspace || targetSessionId === placeholderSessionId)) setPreparingTurn(targetSessionId, false)
      }
    }

    if (!ownsConnection() || (phoneDraft && workspace?.newDraft !== phoneDraft)) return
    // Checking out a branch can yield to another model choice. Only the
    // receipt for the submitted choice may replace its pending selection.
    const currentSelection = useSessionRuntimeStore.getState().selections[targetSessionId]
    if (currentSelection !== runtimeSelection &&
        ((runtimeSelection && typeof getProviderIntent(runtimeSelection) === 'object') ||
          (currentSelection && typeof getProviderIntent(currentSelection) === 'object')) &&
        !isAccountRuntimeConfirmed(targetSessionId, sessionState?.awaitingRuntime?.requestId)) return
    const requestId = workspace && !guideId && !isActive && !isMemberSession && !boundEngine
      ? requestPhoneAccountRuntime(targetSessionId)
      : undefined
    // Writing the configuration can synchronously invalidate the phone host.
    if (requestId === false || !ownsConnection()) return
    if (requestId && !isAccountRuntimeConfirmed(targetSessionId, requestId)) {
      const controller = watchPhoneFirstSend()
      phoneRetryRef.current = controller
      setPreparingTurn(targetSessionId, true)
      try {
        await waitForAccountRuntime(targetSessionId, requestId, controller.signal)
        const session = useChatStore.getState().sessions[targetSessionId]
        if (controller.signal.aborted || !ownsConnection() || !session?.isPreparingTurn ||
            session.chatState !== 'idle' || hasBoundEngine(session) || !isAccountRuntimeConfirmed(targetSessionId, requestId) ||
            (phoneDraft && workspace?.newDraft !== phoneDraft)) return
      } finally {
        if (phoneRetryRef.current === controller) phoneRetryRef.current = null
        controller.abort()
        if (ownsConnection()) setPreparingTurn(targetSessionId, false)
      }
    }
    if (!ownsConnection()) return
    const targetDraft = workspace?.getSessionDraft(targetSessionId)
    if (targetSessionId === activeTabId && targetDraft !== submittedDraft) return
    // Mounting the new tab saves a fresh container. Check the editor fields
    // carried across the move before sending on the newly opened socket.
    if (workspace && targetSessionId !== activeTabId &&
        (!targetDraft?.retryFirstSend || targetDraft.input !== input ||
          targetDraft.attachments !== attachments || targetDraft.mentions !== mentions ||
          !!targetDraft.agentTeam !== sendAsTeam ||
          (targetDraft.workspaceReferences?.length ?? 0) !== workspaceReferences.length ||
          workspaceReferences.some((item, index) => targetDraft.workspaceReferences?.[index]?.id !== item.id))) return
    const targetSession = useChatStore.getState().sessions[targetSessionId]
    if (isEngineUnresolved(targetSession) || native !== usesNativeAgent(targetSession)) return
    if (sendAsTeam && (hasBoundEngine(targetSession) || !useSettingsStore.getState().agentTeamsEnabled ||
        useSessionStore.getState().sessions.some(row => row.id === targetSessionId && row.agentProfile === 'lean'))) return
    const targetChatState = targetSession?.chatState ?? 'idle'
    let queueId: string | undefined
    let deliveryUnknown = false
    const draft = {
      ...(selectedCommand && { selectedCommand }),
      composer: {
        text: input,
        mentions,
        prefix,
        slashSkill: skill ? { name: slash, modelText: skill.modelText } : undefined,
      },
      sessionReferences,
      ...(ultracode ? { ultracode: true } : {}),
      ...(turnExpertise && { expertise: turnExpertise }),
      displayContent,
      displayAttachments,
    }
    if (native) {
      if (sendMessage(targetSessionId, text, undefined, { nativeDraft: input }) === false) return
    } else if (guideId) {
      if (targetSessionId !== activeTabId || !sendQueuedUserMessage(targetSessionId, guideId, {
        ...draft, content: contentForModel, attachments: payload,
      })) return
    } else if (!isMemberSession && targetChatState !== 'idle') {
      if (retry || targetDraft?.retryFirstSend) return
      queueId = queueUserMessage(targetSessionId, { ...draft, content: contentForModel, attachments: payload })
    } else {
      if (workspace && targetDraft?.retryFirstSend && !phoneDraft) {
        const pending = workspace.markFirstDraftPending(targetSessionId, targetDraft, contentForModel)
        if (!pending || !ownsConnection()) return
        if (workspace.durableDrafts) {
          const controller = watchPhoneFirstSend()
          phoneRetryRef.current = controller
          setPreparingTurn(targetSessionId, true)
          try {
            const result = await commitFirstDraft(workspace, targetSessionId, controller)
            if (!ownsConnection() || workspace.getPendingFirstDraft(targetSessionId) !== pending) return
            const edit = workspace.getSessionDraft(targetSessionId)
            if (edit) {
              // No frame went out. Put the new edit back on the same checkout.
              workspace.finishFirstDraft(targetSessionId)
              workspace.saveSessionDraft(targetSessionId, { ...edit, retryFirstSend: true, repository: targetDraft.repository })
              if (ownsConnection() && currentChatRef.current === targetSessionId && textRef.current.input === input &&
                  mentionsRef.current === mentions && attachmentsRef.current === attachments) {
                replaceComposerInput(edit.input, edit.mentions ?? [], edit.selectedCommand)
                setComposerAttachments(edit.attachments)
                restoreTeamSelection(edit.agentTeam)
              }
              return
            }
            const current = useChatStore.getState().sessions[targetSessionId]
            if (result !== 'ready' || controller.signal.aborted || !current?.isPreparingTurn ||
                current.chatState !== 'idle' || hasBoundEngine(current) || isEngineUnresolved(current) ||
                !wsManager.isSynchronized(targetSessionId)) {
              workspace.restoreFirstDraft(targetSessionId)
              useUIStore.getState().addToast({
                type: 'error', message: t(result === 'storage' ? 'chat.phoneDraftSaveFailed' : 'chat.antigravity.sendFailed'),
              })
              return
            }
          } finally {
            if (phoneRetryRef.current === controller) phoneRetryRef.current = null
            controller.abort()
            if (ownsConnection()) setPreparingTurn(targetSessionId, false)
          }
        }
      }
      if (!ownsConnection()) return
      // Only an accepted send clears the replacement's placeholder with its user row.
      const replaced = targetSessionId !== activeTabId
      if (replaced) setPreparingTurn(targetSessionId, true)
      try {
        const send = () => {
          // Native draft persistence may have outlived this socket or choice.
          if (!ownsConnection() || (requestId && !isAccountRuntimeConfirmed(targetSessionId, requestId))) return false
          return sendMessage(targetSessionId, contentForModel, payload, draft)
        }
        const sent = legacyFirstTurn && workspace && (phoneDraft || !targetDraft?.retryFirstSend)
          ? workspace.transferFirstDraft(
            targetSessionId,
            phoneDraft ?? { ...submittedDraft, input, mentions, attachments, workDir: activeLaunchWorkDir, team: sendAsTeam },
            phoneDraft?.origin ?? phoneDraft?.workDir,
            contentForModel,
            send,
            { ...legacyFirstTurn, team: sendAsTeam },
          )
          : send()
        if (!ownsConnection()) return
        if (sent === false) {
          if (targetDraft?.retryFirstSend) workspace?.restoreFirstDraft(targetSessionId)
          if (replaced) setPreparingTurn(targetSessionId, false)
          return
        }
      } catch {
        // A transport exception can follow the optimistic row. Leave delivery
        // reconciliation to that row, including after a WebView restart.
        if (!ownsConnection()) return
        deliveryUnknown = true
        if (replaced) setPreparingTurn(targetSessionId, false)
        useUIStore.getState().addToast({ type: 'warning', message: t('teams.memberDeliveryUnknown') })
      }
    }
    // Both socket writes and queue subscribers can synchronously switch hosts.
    if (!ownsConnection()) return
    if (phoneDraft && workspace?.newDraft === phoneDraft && workspace.draftSessionId === activeTabId) {
      workspace.saveNewDraft(undefined, phoneDraft.origin)
    }
    draftActions.remember(targetSessionId, text)
    recordRecentSkills(mentions.flatMap(mention => mention.kind === 'skill' && mention.id ? [mention.id] : []))
    if (!ownsConnection()) return
    // The send can wait for the launch branch to be read again. If the user moved
    // to another chat meanwhile, the editor holds that chat's draft now, not what
    // was just sent: leave it alone. (The sent chat's saved draft is cleared below.)
    if (currentChatRef.current === activeTabId || currentChatRef.current === targetSessionId) {
      if (sendAsTeam) restoreTeamSelection(false)
      replaceComposerInput('', [])
      setComposerAttachments([])
      setPlusMenuOpen(false)
      setSlashMenuOpen(false)
      setFileSearchOpen(false)
      setLocalSlashPanel(null)
    }
    const chatStore = useChatStore.getState()
    if (workspace && submittedDraft && workspace.getSessionDraft(activeTabId!) === submittedDraft) workspace.saveSessionDraft(activeTabId!)
    if (!ownsConnection()) return
    chatStore.clearComposerDraft(activeTabId!)
    chatStore.clearRepositoryLaunchDraft(activeTabId!)
    if (targetSessionId !== activeTabId) {
      chatStore.clearComposerDraft(targetSessionId)
      chatStore.clearRepositoryLaunchDraft(targetSessionId)
    }
    if (!isMemberSession) submitWorkspaceReferences(targetSessionId, workspaceReferences, targetSession, queueId, deliveryUnknown)
  }

  const handleComposerKeyDown = (event: KeyboardEvent): boolean => {
    // Ignore key events during IME composition (e.g. Chinese input method)
    if (composingRef.current || event.isComposing || event.keyCode === 229) return false

    // Route reference selection and directory navigation to the unified menu
    if (isReferenceMenuVisible) {
      const key = event.key
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'ArrowRight' || key === 'Enter' || key === 'Tab' || key === 'Escape') {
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
      // Other keys (typing) should go to the editor - let ProseMirror handle them
      return false
    }

    if (localSlashPanel) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setLocalSlashPanel(null)
        return true
      }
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
      if (event.key === 'Enter' && pendingSlashUiAction?.type !== 'unavailable') {
        const selected = filteredCommands[slashSelectedIndex]
        if (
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
      if (event.key === 'Tab') {
        event.preventDefault()
        const selected = filteredCommands[slashSelectedIndex]
        if (selected) selectSlashCommand(selected.name)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashMenuOpen(false)
        return true
      }
    }

    // Tab or → copies the predicted prompt into the empty draft for editing;
    // it is never sent on the user's behalf. Esc hides it until the next turn.
    if (
      promptSuggestionGhost &&
      textRef.current.input.length === 0 &&
      mentionsRef.current.length === 0 &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    ) {
      if (event.key === 'Tab' || event.key === 'ArrowRight') {
        event.preventDefault()
        composerRef.current?.insertTextAtOffsets(0, 0, promptSuggestionGhost)
        return true
      }
      if (event.key === 'Escape' && activeTabId) {
        event.preventDefault()
        dismissPromptSuggestion(activeTabId)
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
    if (isMemberSession) return false
    const files = event.clipboardData ? getDataTransferFiles(event.clipboardData) : []
    if (files.length === 0) return false

    event.preventDefault()
    if (native) {
      useUIStore.getState().addToast({ type: 'info', message: t('settings.runtime.native.textOnly') })
      return true
    }
    readFiles(files)
    return true
  }

  const removeAttachment = (id: string) => {
    setComposerAttachments((prev) => prev.filter((attachment) => attachment.id !== id))
    if (activeTabId) removeWorkspaceReference(activeTabId, id)
    if (!textRef.current.input && composerAttachments.length === 1) clearOneTimeExpertise()
  }

  const handleMentionClick = (mention: ComposerMention) => {
    if (mention.kind === 'session' && mention.id) useTabStore.getState().openTab(mention.id, mention.label)
    else setReferenceDetail(mention)
  }

  const saveQueuedMessageEdit = () => {
    if (!activeTabId || !queuedComposerRef.current || queuedComposingRef.current) return
    // Enter can flush a ProseMirror transaction before React renders its projection.
    const session = useChatStore.getState().sessions[activeTabId]
    const edit = session?.queuedEdit
    if (!edit || edit.id !== queuedEdit?.id) return
    // A late CLI receipt still belongs to the original row. Only replace it
    // when the prompt or its structured references actually changed.
    const original = session?.queuedUserMessages?.find(message => message.id === edit.id)
    if (original && (original.cliRefusal || edit.originalAccepted)) {
      const previous = queuedEditorDraft(original)
      if (edit.text.trim() === previous.text.trim() && mentionsEqual(edit.mentions, previous.mentions)) {
        setQueuedUserMessageEdit(activeTabId, edit.id)
        return
      }
    }
    const modelText = composerModelText(queuedComposerRef.current, edit.text, edit.mentions)
    updateQueuedUserMessage(activeTabId, edit.id, { text: edit.text, mentions: edit.mentions, modelText })
  }

  const insertSlashCommand = () => {
    if (isMemberSession) return
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? input.length
    const replacement = replaceSlashToken(input, cursorPos, '', { trailingSpace: false })
    setComposerInput(replacement.value)
    setPlusMenuOpen(false)
    setSlashFilter('')
    setSlashMenuOpen(true)
    focusAfterTool(replacement.cursorPos)
  }

  // The "+" capability menu. The hook owns data loading and navigation
  // actions; these handlers are only the composer-local edits (mention badge,
  // slash text, prompt seed) plus the surfaces this composer already opens.
  const insertToolMention = (mention: NewComposerMention) => {
    const cursorPos = composerRef.current?.getSelectionOffsets().start ?? textRef.current.input.length
    const inserted = insertMentionIntoText(textRef.current.input, mentionsRef.current, cursorPos, cursorPos, mention)
    setComposerInput(inserted.text, inserted.mentions)
    focusAfterTool(inserted.cursorPos)
  }

  // The phone's + sheet carries the controls that left its toolbar. A row
  // closes the sheet first and opens the control's own sheet a frame later,
  // so the two never stack.
  const openFromComposerSheet = (open: () => void) => {
    setPlusMenuOpen(false)
    requestAnimationFrame(open)
  }
  const mobileComposerSettings: MobileComposerSetting[] = isMobileComposer && !isMemberSession
    ? [
      ...(!boundEngine ? [{
        key: 'permission',
        icon: <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('permMode.executionPermissions'),
        value: t(PERMISSION_MODE_LABEL_KEYS[resolvedPermissionMode]),
        onSelect: () => openFromComposerSheet(() => permissionSelectorRef.current?.open()),
      }] : []),
      ...(activeTabId && !boundEngine ? [
        {
          key: 'model',
          icon: <Cpu size={16} strokeWidth={1.75} aria-hidden="true" />,
          label: t('chat.mobileSheet.model'),
          value: runtimeModelLabel,
          disabled: isActive,
          onSelect: () => openFromComposerSheet(() => {
            if (currentChatRef.current === activeTabId) modelSelectorRef.current?.open()
          }),
        },
      ] : []),
      ...(activeTabId ? [
        {
          key: 'context',
          icon: <Gauge size={16} strokeWidth={1.75} aria-hidden="true" />,
          label: t('contextIndicator.title'),
          onSelect: () => openFromComposerSheet(() => contextUsageRef.current?.open()),
        },
      ] : []),
      ...(workspace?.browserViewer && activeTabId && sessionState?.browserActivities ? [{
        key: 'browser',
        icon: <Globe size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('workspace.launcher.browser'),
        onSelect: () => openFromComposerSheet(() => {
          if (currentChatRef.current !== activeTabId || getPhoneWorkspace() !== workspace) return
          if (!workspace.openBrowser(activeTabId)) {
            useUIStore.getState().addToast({ type: 'warning', message: t('workspace.browser.use.disconnected') })
          }
        }),
      }] : []),
      // A lean session's badge and info button left the toolbar: beside the
      // model they squeezed its name to one letter. The mode is locked, so
      // this row only opens what it includes.
      ...(isLean ? [{
        key: 'agentProfile',
        icon: <Feather size={16} strokeWidth={1.75} aria-hidden="true" />,
        label: t('agentProfile.label'),
        value: t('agentProfile.lean'),
        onSelect: () => openFromComposerSheet(() => agentProfileRef.current?.open()),
      }] : []),
    ]
    : []

  // Desktop: the quiet glyph (or, once writes run unattended, the named chip)
  // sits first in the trailing group. A phone keeps it after the chips, where
  // it only appears when some writes run unattended.
  const permissionSelector = isMemberSession || boundEngine ? null : (
    <PermissionModeSelector
      lean={isLean}
      ref={permissionSelectorRef}
      sessionId={activeTabId ?? undefined}
      {...(retryingFirstTurn && activeTabId && {
        value: resolvedPermissionMode,
        onChange: (mode: PermissionMode) => {
          // The server's mode confirmation may arrive after the branch read.
          phoneRetryRef.current?.abort()
          useChatStore.getState().setSessionPermissionMode(activeTabId, mode)
        },
      })}
      workDir={resolvedWorkDir}
      compact={useCompactControls}
      trigger={isMobileComposer ? 'elevatedOnly' : 'quiet'}
      // On the desktop the trigger sits at the right of the card: a menu that
      // opened rightwards from it ran past the card and the window edge.
      menuAlign={isMobileComposer ? 'left' : 'right'}
    />
  )

  // A member's model belongs to the team runtime, which restarts its CLI as the
  // same member. The session runtime path (`setSessionRuntime`) would restart
  // it as an ordinary chat and lose who it is, so the picker never takes it.
  const handleMemberRuntimeChange = (picked: RuntimeSelection) => {
    if (!activeTabId || !memberRuntimeSelection || memberExecutionChanged()) return
    const sameModel = picked.providerId === memberRuntimeSelection.providerId &&
      picked.modelId === memberRuntimeSelection.modelId
    if (sameModel && picked.effortLevel === memberRuntimeSelection.effortLevel) return
    // A member without an effort runs on its model's default. Picking another
    // model fills in the composer-wide effort, which it never chose; only an
    // edit of the effort itself sets one.
    const selection = !sameModel && !memberRuntimeSelection.effortLevel
      ? { ...picked, effortLevel: undefined }
      : picked
    setMemberRuntimeSaving(true)
    void useTeamStore.getState().updateMemberRuntime(activeTabId, selection)
      .catch((error) => {
        useUIStore.getState().addToast({
          type: 'error',
          message: t('teams.memberModelUpdateFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        })
      })
      .finally(() => setMemberRuntimeSaving(false))
  }

  const capabilityMenu = useCapabilityMenu({
    open: plusMenuOpen && !isMemberSession && !native,
    sessionId: activeTabId,
    agentTeamDisabledReason,
    cwd: referenceCwd,
    references: composerReferences,
    lean: isLean,
    // A lean conversation's mode is fixed; its row only says so. A phone's "+"
    // sheet opens its own sheet from a settings row instead.
    agentProfile: isLean && !isMobileComposer ? { value: 'lean' } : undefined,
    handlers: {
      onInsertMention: reference => insertToolMention(composerReferenceToMention(reference)),
      onInsertSlashText: (command) => {
        const cursorPos = composerRef.current?.getSelectionOffsets().start ?? textRef.current.input.length
        const replacement = insertCapabilityCommand(textRef.current.input, cursorPos, command)
        setComposerInput(replacement.value, undefined, replacement.selectedCommand ?? null)
        focusAfterTool(replacement.cursorPos)
      },
      onAttachment: openPicker,
      onSlashTrigger: insertSlashCommand,
      onSaveWorkflow: () => openLocalPanel('save-workflow'),
      onReferencesChanged: () => setReferencesVersion(version => version + 1),
      onClose: () => setPlusMenuOpen(false),
    },
  })

  // The menu owns consent. Once confirmed, the choice belongs to the draft
  // even if settings or the current engine later block new team requests.
  const agentTeamArmed = teamRequested || capabilityMenu.agentTeamArmed
  function restoreTeamSelection(requested = false) {
    capabilityMenu.agentTeamsNotice.onClose()
    capabilityMenu.disarmAgentTeam()
    setTeamRequested(requested)
    agentTeamRef.current = requested
  }
  const toolSections = useMemo(() => teamRequested ? capabilityMenu.sections.map(section => ({
    ...section,
    items: section.items.map(item => item.action?.type === 'toggleAgentTeam'
      ? { ...item, switch: { checked: true, disabled: false }, disabledReason: undefined }
      : item),
  })) : capabilityMenu.sections, [capabilityMenu.sections, teamRequested])

  useEffect(() => () => phoneRetryRef.current?.abort(), [
    activeTabId, visible, agentTeamArmed, resolvedPermissionMode,
  ])

  // Android may destroy the WebView without an unmount. The first render
  // after a tab change still holds the outgoing editor's projection.
  useEffect(() => {
    if (input !== textRef.current.input || mentions !== mentionsRef.current || attachments !== attachmentsRef.current) return
    if (capabilityMenu.agentTeamArmed) restoreTeamSelection(true)
    if (!workspace || !activeTabId || !ownsEditor()) return
    const saved = workspace.getSessionDraft(activeTabId)
    // A folder switch may have reached the server even with an empty editor.
    // Clearing text or remounting must keep its lookup key until confirmation.
    const draft = currentComposerDraft(activeTabId, !!saved?.pendingCreationId)
    if (workspace.draftSessionId === activeTabId) {
      const previous = workspace.newDraft
      workspace.saveNewDraft(draft
        ? { ...previous, ...draft, team: agentTeamArmed, workDir: previous?.workDir ?? referenceCwd }
        : undefined, previous?.origin, activeTabId)
    } else if (activeTabType === 'session' && (draft || saved)) {
      workspace.saveSessionDraft(activeTabId, draft)
    }
  }, [activeTabId, activeTabType, workspace, input, mentions, attachments, agentTeamArmed, workspaceReferences,
    currentComposerDraft, ownsEditor, referenceCwd])

  useEffect(() => {
    if (!workspace || !activeTabId || activeTabType !== 'session' || !sessionState || !visible || !ownsEditor()) return
    const draft = reconcileFirstDraft(workspace, activeTabId, sessionState)
    if (!draft || currentComposerDraft(activeTabId)) return
    setComposerInput(draft.input, draft.mentions ?? [], draft.selectedCommand ?? null)
    setComposerAttachments(draft.attachments)
    restoreTeamSelection(draft.agentTeam)
    restoreReferences(activeTabId, draft.workspaceReferences)
    useUIStore.getState().addToast({ type: 'warning', message: t('teams.memberDeliveryUnknown') })
  }, [workspace, activeTabId, activeTabType, sessionState, visible, currentComposerDraft, ownsEditor, restoreReferences, setComposerInput, setComposerAttachments, t])

  const composerPlaceholder =
    native && !isWorkspaceMissing
      ? t('settings.runtime.native.placeholder')
      : agentTeamArmed && !isWorkspaceMissing && !questionPending && !isMemberSession
      ? t('chat.capabilities.teamPlaceholder')
      : isHeroComposer
      ? t('empty.placeholder')
      : isWorkspaceMissing
        ? workspaceState === 'worktree_removed'
          ? t('chat.placeholderWorktreeRemoved')
          : t('chat.placeholderMissing')
        : questionPending
          ? t('chat.placeholderQuestionPending')
          : isMemberSession
            ? memberContextFull
              ? t('teams.memberContextLimitPlaceholder')
              : t('teams.memberPlaceholder')
            : t(useCompactControls ? 'empty.placeholder' : 'chat.placeholder')

  const stopButton = stopOffer && (
    <Button
      variant="primary"
      size="base"
      shape="circle"
      onClick={stop}
      disabled={!!sessionState?.pendingStop || (native && (!nativeReady || sessionState?.nativeStopPending))}
      aria-label={t('common.stop')}
      title={t('chat.stopTitle')}
      className={`shrink-0 ${touchActions ? 'h-11 w-11' : ''}`}
      icon={<Square data-icon="stop" size={touchActions ? 12 : 10} strokeWidth={2} fill="currentColor" aria-hidden="true" />}
    />
  )

  // On a phone a waiting request takes the composer's place (MessageList shows
  // a marker where the card was). Not for a member's page or a side chat:
  // neither hosts its list with `decisionsInComposer`, so the card stays there.
  const showSessionModel = !isMemberSession && !!activeTabId && (!boundEngine || retryNativeSelection)
  const approvalInComposer = isMobileComposer && !isMemberSession && !sideChat && !!activeTabId &&
    listPendingPermissions(sessionState).length > 0
  if (approvalInComposer) {
    return (
      <div
        ref={shellRef}
        data-testid="chat-input-shell"
        data-session-id={activeTabId}
        className="composer-fade bg-[var(--color-surface)] px-3 pb-[calc(env(safe-area-inset-bottom)+10px)] pt-1"
      >
        <MobileApprovalDock sessionId={activeTabId} stopButton={stopButton} />
      </div>
    )
  }

  return (
    <div
      ref={shellRef}
      data-testid="chat-input-shell"
      data-session-id={activeTabId ?? undefined}
      // The docked composer floats over the end of the transcript: no top
      // divider, and `composer-fade` dissolves the last 28px of the thread into
      // the page ground above the card instead of cutting it off. The hero
      // composer sits in open space, so it needs neither.
      className={
        isHeroComposer
          ? `bg-[var(--color-surface)] ${isMobileComposer ? 'px-4 pb-3' : 'px-8 pb-4'}`
          : `composer-fade bg-[var(--color-surface)] ${
            isMobileComposer
              ? 'px-3 pb-[calc(env(safe-area-inset-bottom)+10px)] pt-1'
              : compact ? 'px-4 pb-4 pt-1' : 'px-6 pb-5 pt-1'
          }`
      }
    >
      <div
        className={
          isHeroComposer
            ? 'mx-auto flex w-full max-w-3xl flex-col'
            // Match the transcript even while a side panel tightens padding.
            : `${isMobileComposer ? 'mx-0 max-w-none' : 'mx-auto max-w-[var(--chat-content-max-width)]'}`
        }
      >
        <div
          ref={panelRef}
          data-testid="chat-input-panel"
          className={`glass-panel glass-panel--composer ${isMobileComposer ? '' : 'workbench-composer'} relative flex flex-col overflow-visible ${
            useCompactControls ? 'rounded-[var(--radius-xl)] p-2' : 'rounded-[var(--radius-3xl)] p-3'
          } ${isDragActive ? 'composer-drop-target-active' : ''}`}
          {...dragHandlers}
        >
          {isDragActive && (
            <ComposerDropOverlay
              testId="chat-input-drop-overlay"
              title={t('chat.dropFilesTitle')}
              description={t('chat.dropFilesHint')}
            />
          )}

          {isReferenceMenuVisible && (
            <ComposerReferenceMenu
              ref={fileSearchRef}
              id={referenceMenuId}
              references={composerReferences}
              referencesLoading={referenceCurrent?.loading ?? true}
              referencesError={referenceCurrent?.error}
              onActiveChange={setReferenceOptionId}
              cwd={activeLaunchWorkDir || resolvedWorkDir || ''}
              filter={atFilter}
              compact={isMobileComposer}
              onNavigate={(relativePath) => {
                if (atCursorPos < 0) return
                const replacement = `@${relativePath}`
                const tokenEnd = atCursorPos + 1 + atFilter.length
                const newValue = `${input.slice(0, atCursorPos)}${replacement}${input.slice(tokenEnd)}`
                const newCursorPos = atCursorPos + replacement.length
                setComposerInput(newValue)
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
                setComposerInput(inserted.text, inserted.mentions)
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

          {!native && !isMemberSession && localSlashPanel && (
            <div ref={slashMenuRef}>
              <LocalSlashCommandPanel
                command={localSlashPanel}
                sessionId={activeTabId ?? undefined}
                cwd={activeLaunchWorkDir || resolvedWorkDir}
                commands={allSlashCommands}
                onClose={() => setLocalSlashPanel(null)}
              />
            </div>
          )}

          {isSlashMenuVisible && (
            <SlashCommandMenu
              isSearching={Boolean(slashFilter.trim())}
              ref={slashMenuRef}
              id={slashMenuId}
              groups={filteredCommandGroups}
              references={composerReferences}
              selectedIndex={slashSelectedIndex}
              itemRefs={slashItemRefs}
              onSelect={selectSlashCommand}
              onHighlight={setSlashSelectedIndex}
              showKeyboardHints={!isMobileComposer}
            />
          )}

          {failedQuestion && (
            <div className="flex min-w-0 items-center gap-2 px-2 py-1 text-sm text-[var(--color-text-secondary)]">
              <span id={failedQuestionErrorId} role="alert" className="shrink-0 text-xs">{t('chat.antigravity.rejected')}</span>
              <span className="min-w-0 flex-1 truncate" title={failedQuestion.input}>
                {failedQuestion.input}
              </span>
              <Button
                variant="ghost"
                size="sm"
                aria-describedby={failedQuestionErrorId}
                disabled={composerDisabled || !!input}
                onClick={() => {
                  if (textRef.current.input || composingRef.current) return
                  replaceComposerInput(failedQuestion.input, failedQuestion.mentions)
                  dismissFailedQuestion()
                  composerRef.current?.focus()
                }}
              >
                {t('sidebar.restoreSession')}
              </Button>
              <IconButton
                icon={<Trash2 size={14} aria-hidden="true" />}
                label={t('common.delete')}
                aria-describedby={failedQuestionErrorId}
                size="sm"
                tone="muted"
                hoverTone="danger"
                onClick={dismissFailedQuestion}
              />
            </div>
          )}

          {!native && !isMemberSession && activeTabId && queuedUserMessages.length > 0 && (
            <div
              data-testid="pending-user-message-list"
              className="max-h-[32vh] space-y-1.5 overflow-y-auto overscroll-contain p-1"
            >
              {queuedUserMessages.map((message) => {
                const isEditing = queuedEdit?.id === message.id
                const canGuide = !message.recoveredFromRewind && !message.delivery && (!message.paused || (!workspace && isActive))
                const actionLabel = canGuide ? guideLabel : message.delivery ? t('chat.antigravity.retry') : t('common.send')
                const expertiseLabel = message.expertise?.ids.map(id => t(`expertise.${id}`)).join(t('toolGroup.separator'))
                const descriptionId = `${queuedListId}-${message.id}`
                const stacked = useCompactControls && !isEditing
                const filenames = (message.displayAttachments ?? message.attachments)?.map(item =>
                  item.name || (item.path && basenameOf(item.path)) ||
                    t(item.type === 'image' ? 'openWith.fileType.image' : 'openWith.fileType.file')
                ).join(' · ')
                return (
                  <div
                    key={message.id}
                    data-testid="pending-user-message"
                    className={[
                      'min-h-9 min-w-0 items-center rounded-[var(--radius-md)] py-1 pl-2.5 pr-1',
                      useCompactControls
                        ? 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-1 gap-y-0.5'
                        : 'flex gap-2.5',
                      'border border-dashed border-[var(--color-outline)]',
                      'text-[13px] text-[var(--color-text-secondary)]',
                    ].join(' ')}
                  >
                    <span
                      role={message.delivery ? 'alert' : undefined}
                      className={`flex min-w-0 items-center gap-1 text-xs [overflow-wrap:anywhere] ${stacked ? 'col-start-2 row-start-1 justify-self-end pr-1.5' : ''}`}
                    >
                      {message.delivery && (
                        <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-error)]" />
                      )}
                      {message.delivery === 'uncertain' ? t('chat.antigravity.uncertain')
                        : message.delivery === 'rejected' ? t('chat.antigravity.rejected')
                        : sideChat && sessionState?.connectionState === 'connecting' ? t('status.connecting')
                        : message.paused ? t('chat.activeGoal.paused') : t('chat.pendingMessageQueuedLabel')}
                    </span>
                    <div
                      id={descriptionId}
                      className={useCompactControls
                        ? `row-start-1 min-w-0 pt-1 pr-1.5 ${stacked ? 'col-start-1' : 'col-span-full'}` : 'min-w-0 flex-1'}
                    >
                      {expertiseLabel && !isEditing && (
                        <div className="truncate text-xs" title={expertiseLabel}>{expertiseLabel}</div>
                      )}
                      {isEditing ? (
                        <MentionComposer
                          ref={queuedComposerRef}
                          value={queuedEdit.text}
                          mentions={queuedEdit.mentions}
                          onMentionClick={handleMentionClick}
                          onChange={(text, mentions) => setQueuedUserMessageEdit(activeTabId, message.id, { text, mentions })}
                          onCompositionStart={() => { queuedComposingRef.current = true }}
                          onCompositionEnd={() => { queuedComposingRef.current = false }}
                          onKeyDown={(event) => {
                            if (queuedComposingRef.current || event.isComposing || event.keyCode === 229) return false
                            if (event.key !== 'Escape' && (event.key !== 'Enter' || event.shiftKey)) return false
                            event.preventDefault()
                            if (event.key === 'Escape') setQueuedUserMessageEdit(activeTabId, message.id)
                            else saveQueuedMessageEdit()
                            return true
                          }}
                          aria={{
                            'aria-label': t('chat.pendingMessageEditInput'),
                            'aria-describedby': filenames ? `${descriptionId}-files` : undefined,
                          }}
                          className="min-w-0"
                          editorClassName="max-h-32 overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-xs text-[var(--color-text-primary)] outline-none focus:border-[var(--color-border-focus)]"
                        />
                      ) : message.displayContent && (
                        <div className="truncate font-medium text-[var(--color-text-primary)]" title={message.displayContent}>
                          {message.displayContent}
                        </div>
                      )}
                      {filenames && (
                        <div className="flex min-w-0 items-center gap-1 text-xs">
                          <Paperclip size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                          <span id={`${descriptionId}-files`} className={message.delivery ? '[overflow-wrap:anywhere]' : 'truncate'} title={filenames}>{filenames}</span>
                        </div>
                      )}
                    </div>
                    {isEditing ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={saveQueuedMessageEdit}
                          disabled={!queuedEdit.text.trim()}
                          aria-describedby={descriptionId}
                          className={isMobileComposer ? 'min-h-11 min-w-11' : undefined}
                        >
                          {t('common.save')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setQueuedUserMessageEdit(activeTabId, message.id)}
                          aria-describedby={descriptionId}
                          className={isMobileComposer ? 'min-h-11 min-w-11' : undefined}
                        >
                          {t('common.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <div className={`flex shrink-0 items-center gap-1 ${stacked ? 'col-span-full justify-end' : ''}`}>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={composerDisabled || (canGuide && hasDraft && expertise.blocked) ||
                            !sessionState || !canSendQueuedUserMessage(sessionState, message, listedSession)}
                          loading={sessionState?.awaitingRuntime?.message === message || (canGuide && readingFiles)}
                          onClick={() => {
                            if (!ownsEditor() || (canGuide && isReadingFiles())) return
                            if (hasDraft && canGuide) void handleSubmit(message.id)
                            else sendQueuedUserMessage(activeTabId, message.id)
                          }}
                          aria-label={actionLabel}
                          aria-describedby={descriptionId}
                          title={actionLabel}
                          className={isMobileComposer ? 'min-h-11 min-w-11' : undefined}
                          icon={message.delivery
                            ? <RotateCw size={14} strokeWidth={1.75} aria-hidden="true" />
                            : <CornerDownRight size={14} strokeWidth={1.75} aria-hidden="true" />}
                        >
                          {canGuide ? t('chat.pendingMessageGuide') : actionLabel}
                        </Button>
                        <IconButton
                          id={`${descriptionId}-edit`}
                          icon={<Pencil size={14} strokeWidth={1.75} aria-hidden="true" />}
                          label={t('chat.pendingMessageEdit')}
                          aria-describedby={descriptionId}
                          size={isMobileComposer ? '2xl' : 'sm'}
                          tone="muted"
                          disabled={!!queuedEdit}
                          onClick={() => setQueuedUserMessageEdit(activeTabId, message.id, queuedEditorDraft(message))}
                        />
                        <IconButton
                          icon={<Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />}
                          label={t('chat.pendingMessageDelete')}
                          aria-describedby={descriptionId}
                          size={isMobileComposer ? '2xl' : 'sm'}
                          tone="muted"
                          hoverTone="danger"
                          onClick={() => removeQueuedUserMessage(activeTabId, message.id)}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {native && deliveryState && deliveryState !== 'pending' && deliveryState !== 'completed' && (
            <div role={deliveryState === 'error' ? 'alert' : 'status'} className="px-2 pt-2 text-xs text-[var(--color-text-secondary)]">
              {unconfirmedNativeResult
                ? t('settings.runtime.native.unconfirmedResult')
                : t(`settings.runtime.native.${deliveryState}`)}
            </div>
          )}
          {(nativeExtras || sessionState?.nativeStopPending) && (
            <div role="status" className="px-2 pt-2 text-xs text-[var(--color-text-secondary)]">
              {sessionState?.nativeStopPending ? t('session.activity.status.stopping') : t('settings.runtime.native.removeExtras')}
            </div>
          )}
          {composerAttachments.length > 0 && (
            <div className="px-2 pt-2">
              <AttachmentGallery
                attachments={composerAttachments}
                variant="composer"
                onRemove={removeAttachment}
                onFocusEditor={focusDraftEditor}
              />
            </div>
          )}

          {isHeroComposer ? (
            <div className="flex items-start">
              <MentionComposer
                ref={composerRef}
                rootRef={composerContainerRef}
                value={input}
                mentions={mentions}
                onMentionClick={handleMentionClick}
                onChange={handleComposerChange}
                onKeyDown={handleComposerKeyDown}
                onPaste={handleComposerPaste}
                onCompositionStart={() => { composingRef.current = true; dictation.compositionHandlers.onCompositionStart() }}
                onCompositionEnd={() => { composingRef.current = false; dictation.compositionHandlers.onCompositionEnd() }}
                placeholder={composerPlaceholder}
                ghostText={promptSuggestionGhost}
                disabled={composerDisabled}
                // `min-w-0`: a paragraph holding an unbreakable run (a long URL,
                // a hash) has a huge min-content size, and `overflow-wrap:
                // break-word` does not shrink it. Without this the flex item
                // refuses to shrink and the whole editor paints past the panel.
                className="flex-1 min-w-0"
                // The new-session card gives the prompt room to start: a taller
                // resting editor than the docked composer, same type.
                editorClassName="chat-reading-text min-h-12 max-h-[200px] overflow-y-auto px-2.5 py-1 text-[var(--color-text-primary)]"
                aria={{
                  'aria-label': t('chat.messageLabel'),
                  role: isSlashMenuVisible || isReferenceMenuVisible ? 'combobox' : 'textbox',
                  'aria-autocomplete': isSlashMenuVisible || isReferenceMenuVisible ? 'list' : undefined,
                  'aria-expanded': isSlashMenuVisible || isReferenceMenuVisible ? 'true' : undefined,
                  'aria-controls': isReferenceMenuVisible ? referenceMenuId : isSlashMenuVisible ? slashMenuId : undefined,
                  'aria-activedescendant': isReferenceMenuVisible ? referenceOptionId : isSlashMenuVisible
                    ? getSlashCommandOptionId(slashMenuId, slashSelectedIndex)
                    : undefined,
                }}
              />
            </div>
          ) : (
            <MentionComposer
              ref={composerRef}
              rootRef={composerContainerRef}
              value={input}
              mentions={mentions}
              onMentionClick={handleMentionClick}
              onChange={handleComposerChange}
              onKeyDown={handleComposerKeyDown}
              onPaste={handleComposerPaste}
              onCompositionStart={() => { composingRef.current = true; dictation.compositionHandlers.onCompositionStart() }}
              onCompositionEnd={() => { composingRef.current = false; dictation.compositionHandlers.onCompositionEnd() }}
              placeholder={composerPlaceholder}
              ghostText={promptSuggestionGhost}
              disabled={composerDisabled}
              editorClassName={`chat-reading-text ${useCompactControls ? 'min-h-[36px] pb-1 pt-1.5' : 'min-h-7 py-0.5'} max-h-[200px] overflow-y-auto px-2 text-[var(--color-text-primary)]`}
              aria={{
                'aria-label': t('chat.messageLabel'),
                role: isSlashMenuVisible || isReferenceMenuVisible ? 'combobox' : 'textbox',
                'aria-autocomplete': isSlashMenuVisible || isReferenceMenuVisible ? 'list' : undefined,
                'aria-expanded': isSlashMenuVisible || isReferenceMenuVisible ? 'true' : undefined,
                'aria-controls': isReferenceMenuVisible ? referenceMenuId : isSlashMenuVisible ? slashMenuId : undefined,
                'aria-activedescendant': isReferenceMenuVisible ? referenceOptionId : isSlashMenuVisible
                  ? getSlashCommandOptionId(slashMenuId, slashSelectedIndex)
                  : undefined,
              }}
            />
          )}

          {/*
            One toolbar geometry for every variant. The draft and the live
            session used to render two different rows (an inset divider versus
            an edge-to-edge band), so the first message shifted every control.
            The card has no divider now — the editor's own bottom inset and this
            row's top inset separate the two — so the narrow layouts no longer
            need a band of their own either.
          */}
          {/*
            One row that never wraps. The leading group (the "+", the armed
            chips, the run location) gives up width first and truncates the
            location; the trailing group (permission, usage, model, voice, send)
            keeps its own width. The row used to let the trailing group wrap
            onto a second line when a lean badge and its info button were on it,
            which left the first line's right half empty. The lean mode is now a
            row of the "+" menu and, once chosen, a chip on the leading group.
          */}
          <div
            data-testid="chat-input-toolbar"
            data-model-row={!dictationLive && (showSessionModel || !!memberRuntimeSelection) || undefined}
            className={`composer-controls flex min-w-0 items-center justify-between pt-1.5 ${isMobileComposer ? 'gap-1' : 'gap-2'}`}
          >
            {dictationLive && <VoiceRecordingBar dictation={dictation} mobile={isMobileComposer} />}
            <div
              data-testid="chat-input-toolbar-leading"
              hidden={dictationLive}
              className={`composer-controls-start flex min-w-0 items-center gap-1 ${isMobileComposer ? 'shrink-0' : 'shrink'}`}
            >
              {!isMemberSession && (
                <>
                  {!native && (
                    <>
                      <ComposerTools
                        mobile={isMobileComposer}
                        open={plusMenuOpen}
                        onOpenChange={setPlusMenuOpen}
                        settings={mobileComposerSettings}
                        sections={toolSections}
                        cwd={referenceCwd}
                        referencesLoading={referenceCurrent?.loading ?? true}
                        referencesError={referenceCurrent?.error}
                        onSelectFile={insertToolMention}
                        onAction={action => {
                          if (teamRequested && action.type === 'toggleAgentTeam') restoreTeamSelection(false)
                          else capabilityMenu.onAction(action)
                        }}
                      />
                      <ComputerUseEnableDialog {...capabilityMenu.computerUseConsent} />
                      <AgentTeamsCostDialog allowDismiss {...capabilityMenu.agentTeamsNotice} />
                      {expertise.control}
                    </>
                  )}

                  {agentTeamArmed && !isMemberSession ? (
                    <AgentTeamChip touch={isMobileComposer} onRemove={() => restoreTeamSelection(false)} />
                  ) : null}

                  {isLean && !isMobileComposer ? <AgentProfileChip /> : null}

                  {isMobileComposer ? <div className="shrink-0">{permissionSelector}</div> : null}

                  {showLocationInToolbar && (
                    <div data-testid="chat-input-toolbar-location" className="min-w-0 flex-1">
                      {embedLaunchControlsInToolbar ? (
                        <RepositoryLaunchControls
                          // One instance per chat: what it holds (which branch it chose
                          // itself, the context it read) belongs to this chat, and
                          // ChatInput is reused as the user moves between empty chats.
                          key={activeTabId}
                          ref={launchControlsRef}
                          visible={visible}
                          workDir={activeLaunchWorkDir}
                          onWorkDirChange={handleLaunchWorkDirChange}
                          branch={launchBranch}
                          onBranchChange={setLaunchBranch}
                          branchAutomatic={launchBranchAutomatic}
                          onBranchAutomaticChange={setLaunchBranchAutomatic}
                          useWorktree={launchUseWorktree}
                          onUseWorktreeChange={setLaunchUseWorktree}
                          onLaunchReadyChange={setLaunchReady}
                          disabled={isActive || launchTransitioning}
                          placement="toolbar"
                        />
                      ) : (
                        <ProjectContextChip
                          workDir={resolvedWorkDir}
                          projectRoot={activeSession?.projectRoot}
                          repoName={gitInfo?.repoName || null}
                          branch={gitInfo?.branch || null}
                          sourceWorkDir={gitInfo?.worktree?.sourceWorkDir || null}
                          isWorktree={!!gitInfo?.worktree?.enabled}
                          worktreeSlug={gitInfo?.worktree?.slug || null}
                          worktreePath={gitInfo?.worktree?.path || gitInfo?.worktree?.plannedPath || null}
                          variant="toolbar"
                        />
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <div
              data-testid="chat-input-toolbar-trailing"
              hidden={dictationLive}
              className={isMobileComposer
                ? 'flex min-w-0 flex-1 items-center justify-end gap-1'
                : 'composer-controls-end flex shrink-0 items-center justify-end gap-1'}
            >
              {!isMobileComposer ? permissionSelector : null}
              {!native && activeTabId && (!isMemberSession || memberCliSessionId) && (
                <ContextUsageIndicator
                  ref={contextUsageRef}
                  // A member page has no "+" sheet to open the breakdown from.
                  hideTrigger={isMobileComposer && !isMemberSession}
                  sessionId={memberCliSessionId ?? activeTabId}
                  chatState={chatState}
                  messageCount={messageCount}
                  contentRevision={sessionState?.historyMutationEpoch ?? 0}
                  runtimeSelectionKey={isMemberSession ? memberRuntimeKey : runtimeSelectionKey}
                  fallbackModelLabel={isMemberSession ? memberModel : sessionState?.antigravity?.modelId ?? runtimeModelLabel}
                  runtimeUsage={sessionState?.runtimeSnapshot}
                  lastGeneration={isMemberSession ? undefined : sessionState?.lastGeneration}
                  compact={useCompactControls}
                  refreshNonce={
                    (sessionState?.compactCount ?? 0) +
                    (sessionState?.runtimeConfigReadyCount ?? 0)
                  }
                />
              )}
              {isMobileComposer && (
                <AgentProfileControl
                  ref={agentProfileRef}
                  value={isLean ? 'lean' : 'standard'}
                />
              )}
              {showSessionModel && (
                <ModelSelector
                  ref={modelSelectorRef}
                  onModelSelected={isMobileComposer ? undefined : () => composerRef.current?.focus()}
                  runtimeKey={activeTabId}
                  lockedProviderId={sideChat ? runtimeSelection?.providerId ?? null : undefined}
                  disabled={!visible || dictationLive || isActive}
                  compact={useCompactControls}
                  fluid={isMobileComposer}
                />
              )}
              {memberRuntimeSelection && (
                <ModelSelector
                  key={memberCliSessionId}
                  runtimeSelection={memberRuntimeSelection}
                  onModelSelected={isMobileComposer ? undefined : () => composerRef.current?.focus()}
                  onRuntimeSelectionChange={handleMemberRuntimeChange}
                  effortEditable
                  disabled={!visible || dictationLive || isActive || memberRuntimeSaving}
                  compact={useCompactControls}
                  fluid={isMobileComposer}
                />
              )}
              {input.trim() && !native && !composerDisabled && !isMemberSession && (
                <DraftActionButton actions={draftActions} mobile={isMobileComposer} />
              )}
              {!native && <VoiceInputButton dictation={dictation} blocked={composerDisabled} mobile={isMobileComposer} />}
              {touchSubmit && (
                <Button
                  variant="accent"
                  shape="circle"
                  aria-label={touchSubmitLabel}
                  loading={readingFiles}
                  title={touchSubmitLabel}
                  className="h-11 w-11 shrink-0"
                  icon={pendingSlashUiAction ? <ArrowUp size={18} aria-hidden /> : <ListPlus size={18} aria-hidden />}
                  onClick={() => void handleSubmit()}
                />
              )}
              {stopButton}
              {stopOffer !== 'turn' && (
                <Button
                  variant="accent"
                  size="base"
                  shape="circle"
                  onClick={() => void handleSubmit()}
                  disabled={!canSubmit}
                  loading={readingFiles}
                  aria-label={isMemberSession ? t('common.send') : t('common.run')}
                  title={isMemberSession ? t('common.send') : t('common.run')}
                  className={`shrink-0 ${touchActions ? 'h-11 w-11' : ''}`}
                  icon={<ArrowUp data-icon="send" size={touchActions ? 18 : 16} strokeWidth={2} aria-hidden="true" />}
                />
              )}
            </div>
          </div>

        </div>

        {!native && <input key={pickerKey} ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileSelect} />}

        {/* On a phone, a session under way names its project in the top bar;
            only a session still choosing where to run needs the picker here. */}
        {!isMemberSession && !showLocationInToolbar && !(isMobileComposer && messageCount > 0) && (
          <div className={useCompactControls ? 'mt-2 flex min-w-0 px-1' : 'mt-3 px-1'}>
            {!showLaunchControls ? (
              <ProjectContextChip
                workDir={resolvedWorkDir}
                projectRoot={activeSession?.projectRoot}
                repoName={gitInfo?.repoName || null}
                branch={gitInfo?.branch || null}
                sourceWorkDir={gitInfo?.worktree?.sourceWorkDir || null}
                isWorktree={!!gitInfo?.worktree?.enabled}
                worktreeSlug={gitInfo?.worktree?.slug || null}
                worktreePath={gitInfo?.worktree?.path || gitInfo?.worktree?.plannedPath || null}
                compact={useCompactControls}
              />
            ) : (
              <RepositoryLaunchControls
                key={activeTabId}
                ref={launchControlsRef}
                visible={visible}
                workDir={activeLaunchWorkDir}
                onWorkDirChange={handleLaunchWorkDirChange}
                branch={launchBranch}
                onBranchChange={setLaunchBranch}
                branchAutomatic={launchBranchAutomatic}
                onBranchAutomaticChange={setLaunchBranchAutomatic}
                useWorktree={launchUseWorktree}
                onUseWorktreeChange={setLaunchUseWorktree}
                onLaunchReadyChange={setLaunchReady}
                disabled={isActive || launchTransitioning}
              />
            )}
          </div>
        )}
      </div>
      <ComposerReferenceDetail mention={referenceDetail} onClose={() => setReferenceDetail(null)} />
      {creationDialog}
    </div>
  )
}
