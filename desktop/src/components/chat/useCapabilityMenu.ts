import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { agentsApi, type AgentDefinition } from '@/api/agents'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { computerUseApi, type ComputerUseStatus } from '@/api/computerUse'
import { connectorsApi } from '@/api/connectors'
import { marketApi } from '@/api/market'
import { workflowsApi } from '@/api/workflows'
import { useTranslation } from '@/i18n'
import { COMPUTER_USE_ENABLE_REQUEST, needsComputerUsePermissionCard } from '@/lib/computerUseEnable'
import { dismissAgentTeamsNotice, isAgentTeamsNoticeDismissed } from '@/lib/agentTeamsNotice'
import { readRecentSkills } from '@/lib/recentSkills'
import { useMarketStore } from '@/stores/marketStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSkillStore } from '@/stores/skillStore'
import { MARKET_TAB_ID, SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { getDesktopHost } from '@/lib/desktopHost'
import { canOpenPhoneSettingsTab, getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import type { ConnectorDto } from '@/types/connector'
import type { ComposerReferenceCandidate } from '@/types/composerReference'
import type { NormalizedSkill } from '@/types/market'
import type { WorkflowDefinition } from '@/types/workflow'
import type { AgentProfile } from '@/types/session'
import type { MentionComposerHandle } from './MentionComposer'
import { phoneSessionCommandError } from './composerUtils'
import {
  buildCapabilitySections,
  type CapabilityAction,
  type CapabilityMenuItem,
  type CapabilityMenuSection,
} from './capabilityMenuModel'

// The editor syncs its document when the menu closes. Restore the selection
// in that commit so a later frame cannot steal focus from a reopened menu.
export function useComposerToolFocus(open: boolean, editor: RefObject<MentionComposerHandle | null>) {
  const pendingCursor = useRef<number | null>(null)
  useEffect(() => {
    if (open || pendingCursor.current === null) return
    const offset = pendingCursor.current
    pendingCursor.current = null
    editor.current?.focus()
    editor.current?.setSelectionOffsets(offset)
  }, [open, editor])

  return (offset: number) => {
    pendingCursor.current = offset
  }
}

/**
 * Data and action interpretation for the composer's capability menu, shared by
 * both composers (ChatInput and EmptySession) so the two stay identical by
 * construction rather than by a parity test.
 *
 * Parents refresh the shared skill/plugin references on each +, @ or slash
 * menu opening and clear stale entries while loading. This hook lazy-loads
 * the remaining capabilities and re-fetches them on each opening because
 * Settings can change while a session is running. Fetches are dropped when
 * the menu closes mid-flight.
 *
 * It also owns the composer's Agent Team switch (armed for the next message)
 * and the Computer Use consent dialog the menu's switch opens.
 */

export type CapabilityMenuComposerHandlers = {
  /** Insert a skill/plugin mention badge at the cursor. */
  onInsertMention(reference: ComposerReferenceCandidate): void
  /** Insert `/command ` as plain text (agent runs, workflow runs). */
  onInsertSlashText(command: string): void
  onAttachment(source?: 'camera' | 'photos'): void
  /** Insert the bare `/` trigger and open the slash menu. */
  onSlashTrigger(): void
  /** Open the save-workflow panel above the composer. */
  onSaveWorkflow(): void
  /** A skill was installed from the menu: reload the mention candidates. */
  onReferencesChanged(): void
  onClose(): void
}

export type ComputerUseConsent = {
  open: boolean
  loading: boolean
  platform: 'darwin' | 'win32'
  onClose(): void
  onConfirm(): Promise<void>
}

/** Cost notice shown before the composer arms Agent Teams. */
export type AgentTeamsNotice = {
  open: boolean
  onClose(): void
  onConfirm(options: { dontRemind: boolean }): void
}

type CapabilityMenuData = {
  agents: AgentDefinition[]
  agentEditingCwd?: string
  connectors: ConnectorDto[]
  popularSkills: NormalizedSkill[]
  workflows: WorkflowDefinition[]
  computerUse: { supported: boolean, enabled: boolean, status: ComputerUseStatus | null } | null
}

const EMPTY_DATA: CapabilityMenuData = {
  agents: [],
  connectors: [],
  popularSkills: [],
  workflows: [],
  computerUse: null,
}

const CLOSED_CONSENT = { open: false, loading: false }
const SAFE_SECURITY = new Set(['verified', 'benign'])

/**
 * Curated skills to suggest: installable, cleanly scanned, usable right after
 * the one-click install (no API key to set up), editor picks first.
 */
export function pickPopularSkills(items: NormalizedSkill[]): NormalizedSkill[] {
  return items
    .filter(skill => skill.installState === 'installable' && SAFE_SECURITY.has(skill.securityStatus) && !skill.requiresApiKey)
    .map((skill, index) => ({ skill, index }))
    .sort((a, b) => Number(!!b.skill.featured) - Number(!!a.skill.featured) || a.index - b.index)
    .map(({ skill }) => skill)
}

// Composers on one connection share a catalog. Install state belongs to its host.
let popularSkillsRequest: Promise<NormalizedSkill[]> | null = null
function loadPopularSkills(connection: AbortSignal): Promise<NormalizedSkill[]> {
  popularSkillsRequest ??= marketApi.list({ scope: 'catalog', installed: 'installable', limit: 30 })
    .then(response => pickPopularSkills(response.items))
    .catch((error: unknown) => {
      if (!connection.aborted) popularSkillsRequest = null
      throw error
    })
  return popularSkillsRequest
}

export function resetPopularSkillsCache(): void {
  popularSkillsRequest = null
}

subscribeConnection(resetPopularSkillsCache)

export function useCapabilityMenu(options: {
  open: boolean
  sessionId?: string | null
  lean?: boolean
  agentTeamDisabledReason?: string
  initialTeamArmed?: boolean
  /**
   * Shows the Agent mode row. Without `onChange` the row is the read-only
   * record of a session's fixed mode.
   */
  agentProfile?: { value: AgentProfile, onChange?: (profile: AgentProfile) => void }
  cwd: string
  references: ComposerReferenceCandidate[]
  handlers: CapabilityMenuComposerHandlers
}): {
  sections: CapabilityMenuSection[]
  onAction: (action: CapabilityAction) => void
  /** Agent Team is armed for the next message. */
  agentTeamArmed: boolean
  disarmAgentTeam(): void
  agentTeamsNotice: AgentTeamsNotice
  computerUseConsent: ComputerUseConsent
} {
  const { open, sessionId, cwd, references, handlers, lean = false, agentProfile } = options
  const workspace = getPhoneWorkspace()
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal, connectionSignal)
  const isCurrentHost = useCallback(
    () => !connection.aborted && getPhoneWorkspace() === workspace,
    [connection, workspace],
  )
  const t = useTranslation()
  const [data, setData] = useState<CapabilityMenuData>(EMPTY_DATA)

  // A retained tab can lose the active session without its composer props changing.
  const watchTarget = !!(open && workspace && sessionId && !lean)
  const subscribeTarget = useCallback((notify: () => void) => {
    if (!watchTarget) return () => {}
    const unsubscribeTabs = useTabStore.subscribe(notify)
    const unsubscribeSessions = useSessionStore.subscribe(notify)
    return () => {
      unsubscribeTabs()
      unsubscribeSessions()
    }
  }, [watchTarget])
  const canSaveWorkflow = () => !workspace ||
    (!!sessionId && !phoneSessionCommandError('save-workflow', workspace, { sessionId, cwd }))
  const showSaveWorkflow = useSyncExternalStore(subscribeTarget, canSaveWorkflow, canSaveWorkflow)
  const available = lean ? isLeanAction : workspace
    ? (action: CapabilityAction) => isPhoneAction(action, workspace, data.connectors.length > 0, showSaveWorkflow)
    : null
  const [recentSkillIds, setRecentSkillIds] = useState<string[]>([])
  const [armed, setArmed] = useState(options.initialTeamArmed ?? false)
  const [consent, setConsent] = useState(CLOSED_CONSENT)
  const [agentTeamsNoticeOpen, setAgentTeamsNoticeOpen] = useState(false)
  const agentTeamsEnabled = useSettingsStore(state => state.agentTeamsEnabled)
  const installingSkillIds = useMarketStore(state => state.installingIds)
  const agentTeamArmed = armed && agentTeamsEnabled && !lean
  // A runtime change can prevent arming, but only the user can drop a draft's team request.
  const canArmAgentTeam = agentTeamsEnabled && !lean && !options.agentTeamDisabledReason
  const disabledReason = agentTeamArmed ? undefined : options.agentTeamDisabledReason
  const profileValue = agentProfile?.value
  const profileLocked = agentProfile ? !agentProfile.onChange : undefined

  // A retained composer can see the same path and session id on a new host.
  useLayoutEffect(() => {
    setData(EMPTY_DATA)
    setConsent(CLOSED_CONSENT)
    setAgentTeamsNoticeOpen(false)
  }, [connection, workspace, cwd])

  useEffect(() => {
    if (!canArmAgentTeam) setAgentTeamsNoticeOpen(false)
  }, [canArmAgentTeam])

  useEffect(() => {
    if (!isCurrentHost()) return
    if (!open || lean) {
      // Paired connector status is valid only for the opening that fetched it.
      if (workspace && !workspace.projectRoot) {
        setData(previous => previous.connectors.length ? { ...previous, connectors: [] } : previous)
      }
      return
    }
    let active = true
    const cwdArg = cwd || undefined
    setRecentSkillIds(readRecentSkills())
    // Reopening a local phone project must re-establish its editing grant.
    if (workspace?.projectRoot) setData(EMPTY_DATA)

    // Each source is independent: a failing one (e.g. computer-use off macOS)
    // must not blank the others.
    const load = <T,>(request: Promise<T>, apply: (value: T) => Partial<CapabilityMenuData>) => {
      void request.then(value => {
        if (active && isCurrentHost()) setData(previous => ({ ...previous, ...apply(value) }))
      }).catch(() => {})
    }

    load(agentsApi.list(cwdArg), ({ activeAgents, mobileAgentEditing: grant }) => {
      const editable = grant && typeof grant.project === 'boolean' && typeof grant.user === 'boolean' &&
        (grant.project || grant.user)
      return { agents: activeAgents, agentEditingCwd: editable ? grant.cwd : undefined }
    })
    load(workflowsApi.list(cwdArg), value => ({ workflows: value.workflows }))
    if (workspace?.projectRoot) return () => { active = false }
    load(connectorsApi.list(), value => ({ connectors: value.items }))
    if (!workspace) load(loadPopularSkills(connection), popularSkills => ({ popularSkills }))
    void (async () => {
      try {
        const status = await computerUseApi.getStatus()
        if (!active || !isCurrentHost()) return
        const config = await computerUseApi.getAuthorizedApps()
        if (active && isCurrentHost()) {
          setData(previous => ({
            ...previous,
            computerUse: { supported: status.supported, enabled: config.enabled, status },
          }))
        }
      } catch {
        if (active && isCurrentHost()) {
          setData(previous => ({ ...previous, computerUse: { supported: false, enabled: false, status: null } }))
        }
      }
    })()

    return () => { active = false }
  }, [open, cwd, lean, workspace, connection, isCurrentHost])

  const readOnlyAgents = !!workspace && (!workspace.projectRoot || workspace.remote || !cwd || data.agentEditingCwd !== cwd)
  const sections = useMemo(() => buildCapabilitySections({
    skills: references.filter(reference => reference.kind === 'skill'),
    plugins: references.filter(reference => reference.kind === 'plugin'),
    recentSkillIds,
    popularSkills: data.popularSkills,
    installingSkillIds,
    agents: data.agents,
    connectors: data.connectors,
    readOnlyCatalog: !!workspace,
    readOnlyAgents,
    photoPicker: workspace?.photoPicker,
    workflows: data.workflows,
    agentTeam: { enabled: agentTeamsEnabled, armed: agentTeamArmed, disabledReason },
    computerUse: data.computerUse,
    browserUse: getDesktopHost().isDesktop,
    agentProfile: profileValue ? { value: profileValue, locked: profileLocked ?? true } : undefined,
    t,
  }), [references, recentSkillIds, installingSkillIds, data, agentTeamsEnabled, agentTeamArmed, disabledReason, profileValue, profileLocked, t, workspace, readOnlyAgents])

  const setComputerUseEnabled = (enabled: boolean) => setData(previous => previous.computerUse
    ? { ...previous, computerUse: { ...previous.computerUse, enabled } }
    : previous)

  const installSkill = async (id: string, name: string) => {
    const market = useMarketStore.getState()
    const ok = await market.install(id)
    if (!isCurrentHost()) return
    if (ok) {
      useUIStore.getState().addToast({ type: 'success', message: t('market.installSuccess', { name }) })
      popularSkillsRequest = popularSkillsRequest?.then(items => items.filter(skill => skill.id !== id)) ?? null
      setData(previous => ({ ...previous, popularSkills: previous.popularSkills.filter(skill => skill.id !== id) }))
      handlers.onReferencesChanged()
      // Keep the Settings → Skills browser in sync.
      void useSkillStore.getState().fetchSkills()
      return
    }
    const error = useMarketStore.getState().installError
    if (error) {
      useUIStore.getState().addToast({
        type: 'error',
        message: error.kind === 'generic'
          ? t('market.installError.generic', { message: error.message })
          : t(`market.installError.${error.kind}`),
      })
    }
  }

  const onAction = (action: CapabilityAction) => {
    if (!isCurrentHost() || (available && !available(action))) return
    switch (action.type) {
      case 'attachment':
        handlers.onAttachment(action.source)
        return
      case 'slashTrigger':
        handlers.onSlashTrigger()
        return
      case 'insertMention':
        handlers.onInsertMention(action.reference)
        handlers.onClose()
        return
      case 'insertSlashText':
        handlers.onInsertSlashText(action.command)
        handlers.onClose()
        return
      case 'saveWorkflowPanel':
        if (!canSaveWorkflow()) return
        handlers.onSaveWorkflow()
        handlers.onClose()
        return
      case 'settings':
        useUIStore.getState().setPendingSettingsTab(action.tab)
        useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
        handlers.onClose()
        return
      case 'market':
        useUIStore.getState().setPendingMarketTarget({ section: workspace ? 'connectors' : action.section, connectorId: action.connectorId })
        useTabStore.getState().openTab(MARKET_TAB_ID, t('sidebar.extensions'), 'market')
        handlers.onClose()
        return
      case 'installSkill':
        // The menu stays open: the row turns into "Installing…" and then
        // leaves the suggestions once the skill shows up under All skills.
        void installSkill(action.id, action.name)
        return
      case 'toggleAgentTeam':
        if (!armed && !canArmAgentTeam) return
        if (!armed && !isAgentTeamsNoticeDismissed()) {
          // Arming costs real tokens and time: say so first. Turning it off
          // never asks.
          setAgentTeamsNoticeOpen(true)
          handlers.onClose()
          return
        }
        setArmed(previous => !previous)
        return
      case 'setAgentProfile':
        if (!agentProfile?.onChange || action.profile === agentProfile.value) return
        // Lean has no Agent Teams: the draft drops the arming now, so
        // switching back to Standard does not bring it back unannounced.
        if (action.profile === 'lean' && armed) {
          setArmed(false)
          useUIStore.getState().addToast({ type: 'info', message: t('agentProfile.teamReset') })
        }
        agentProfile.onChange(action.profile)
        return
      case 'toggleComputerUse': {
        if (!data.computerUse?.supported) return
        // Turning it on goes through the same consent dialog as Settings —
        // that confirmation is what authorizes every app.
        if (!data.computerUse.enabled) {
          setConsent({ open: true, loading: false })
          handlers.onClose()
          return
        }
        // Global (not per-session) switch: optimistic flip, roll back on
        // failure. The menu stays open so the user sees the result.
        setComputerUseEnabled(false)
        void computerUseApi.setAuthorizedApps({ enabled: false }).catch(error => {
          if (!isCurrentHost()) return
          setComputerUseEnabled(true)
          useUIStore.getState().addToast({
            type: 'error',
            message: error instanceof Error ? error.message : String(error),
          })
        })
        return
      }
    }
  }

  const agentTeamsNotice: AgentTeamsNotice = {
    open: agentTeamsNoticeOpen,
    onClose: () => setAgentTeamsNoticeOpen(false),
    onConfirm: ({ dontRemind }) => {
      if (!isCurrentHost() || !canArmAgentTeam || !agentTeamsNoticeOpen) return
      if (dontRemind) dismissAgentTeamsNotice()
      setAgentTeamsNoticeOpen(false)
      setArmed(true)
    },
  }

  const computerUseConsent: ComputerUseConsent = {
    open: consent.open,
    loading: consent.loading,
    platform: data.computerUse?.status?.platform === 'win32' ? 'win32' : 'darwin',
    onClose: () => setConsent(CLOSED_CONSENT),
    onConfirm: async () => {
      if (!isCurrentHost() || !consent.open || consent.loading) return
      setConsent({ open: true, loading: true })
      try {
        await computerUseApi.setAuthorizedApps(COMPUTER_USE_ENABLE_REQUEST)
      } catch {
        if (!isCurrentHost()) return
        setConsent({ open: true, loading: false })
        useUIStore.getState().addToast({ type: 'error', message: t('settings.computerUse.configSaveFailed') })
        return
      }
      if (!isCurrentHost()) return
      setComputerUseEnabled(true)
      setConsent(CLOSED_CONSENT)
      if (needsComputerUsePermissionCard(data.computerUse?.status)) {
        try {
          const result = await computerUseApi.openPermissionCard()
          if (!result.ok) throw new Error(result.reason ?? 'permission card failed')
        } catch {
          if (!isCurrentHost()) return
          useUIStore.getState().addToast({ type: 'warning', message: t('settings.computerUse.openCardFailed') })
        }
      }
    },
  }

  return {
    sections: available ? sections.map(section => ({
      ...section,
      searchOnly: lean ? [] : section.searchOnly,
      items: filterAvailableItems(section.items, available),
    })).filter(section => section.items.length > 0) : sections,
    onAction,
    agentTeamArmed,
    disarmAgentTeam: () => setArmed(false),
    agentTeamsNotice,
    computerUseConsent,
  }
}

function isLeanAction(action: CapabilityAction): boolean {
  return action.type === 'attachment' || action.type === 'slashTrigger' || action.type === 'setAgentProfile' ||
    (action.type === 'insertMention' && action.reference.kind === 'skill')
}

function isPhoneAction(
  action: CapabilityAction,
  workspace: PhoneWorkspace,
  hasConnectors: boolean,
  showSaveWorkflow: boolean,
): boolean {
  if (action.type === 'market') return !workspace.projectRoot && hasConnectors && action.section === 'plugins'
  if (action.type === 'settings') return canOpenPhoneSettingsTab(action.tab, workspace)
  if (action.type === 'saveWorkflowPanel') return showSaveWorkflow
  return action.type !== 'installSkill'
}

function filterAvailableItems(items: CapabilityMenuItem[], available: (action: CapabilityAction) => boolean): CapabilityMenuItem[] {
  return items.flatMap(item => {
    if (item.children) {
      const children = filterAvailableItems(item.children, available)
      // Section counts describe installed items, excluding links and menu actions.
      return children.length ? [{ ...item, children }] : []
    }
    return item.choice || (item.action && available(item.action)) ? [item] : []
  })
}
