import { useId, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Folder,
  ListChecks,
  Search,
  Shield,
  ShieldAlert,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import { connectionSignal } from '../../api/connectionLifetime'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import {
  getActionablePermission, getPendingPermission, getRuntimeApproval, permissionChoices, permissionSource,
  useChatStore, type PendingPermission,
} from '../../stores/chatStore'
import { useTabStore } from '../../stores/tabStore'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useProviderStore } from '../../stores/providerStore'
import { useTranslation } from '../../i18n'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Spinner } from '@/components/ui/Spinner'
import { TextArea } from '@/components/ui/TextArea'
import { ModelSelector } from '../controls/ModelSelector'
import { resolveDefaultRuntimeSelection } from '../../lib/runtimeSelection'
import type { RuntimeSelection } from '../../types/runtime'
import type { PermissionUpdate } from '../../types/chat'
import { DiffViewer } from './DiffViewer'
import { toolDiffInput } from './toolCallPresentation'
import { PERMISSION_TOOL_ICONS, extractToolDetails, getPermissionTitle } from './permissionPresentation'
import { PendingDecisionMarker } from './PendingDecisionMarker'
import {
  PlanPreviewCard,
  buildPlanApprovalPermissionUpdates,
  buildPromptPermissionUpdates,
  extractPlanPreview,
  isExitPlanModeTool,
  type PlanApprovalMode,
} from './PlanModePreview'

type Props = {
  sessionId?: string | null
  requestId: string
  requestInstanceId?: string
  toolName: string
  input: unknown
  description?: string
  displayName?: string
  agentId?: string
  /**
   * While the request waits, draw one marker line instead of the card. The
   * phone answers it from the approval bar in the composer's place.
   */
  markerWhenPending?: boolean
}

/** A request that has been answered collapses to one quiet line. */
const RESOLVED_ROW =
  'mb-4 flex min-h-9 min-w-0 items-center gap-2 rounded-[var(--radius-lg)] border border-[var(--color-border)] py-1.5 pl-3 pr-2 text-[13px] text-[var(--color-text-secondary)]'

/** Sunken inset for commands, paths and raw input inside the card. */
const INSET_BLOCK =
  'rounded-[var(--radius-md)] bg-[var(--color-surface-container-low)] px-2.5 py-2 font-mono text-[13px] leading-5 text-[var(--color-text-primary)] [overflow-wrap:anywhere]'

function PendingApproval({
  icon: Icon,
  title,
  label = title,
  request,
  children,
}: {
  icon: LucideIcon
  title: string
  label?: string
  request: PendingPermission
  children: ReactNode
}) {
  const translate = useTranslation()
  const errorId = useId()
  return (
    <div
      role="group"
      aria-label={label}
      aria-describedby={request.approvalError ? errorId : undefined}
      className="mb-4 min-w-0 space-y-2.5 overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-outline)] bg-[var(--color-surface-container-lowest)] px-3 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden="true" size={15} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-secondary)]" />
        <span className="min-w-0 text-[13px] font-semibold leading-5 text-[var(--color-text-primary)] [overflow-wrap:anywhere]">
          {title}
        </span>
        <Badge
          role="status"
          tone="warning"
          icon={request.submitting
            ? <Spinner size={12} />
            : <ShieldAlert aria-hidden="true" size={13} strokeWidth={1.75} />}
        >
          {request.submitting ? translate('trace.waitingForResult') : translate('permission.awaitingApproval')}
        </Badge>
      </div>
      {children}
      {request.approvalError && (
        <p id={errorId} role="alert" className="text-[13px] text-[var(--color-error)]">
          {translate(request.approvalError)}
        </p>
      )}
    </div>
  )
}

const DECISION_ROW =
  'flex flex-wrap items-center gap-1.5 [[data-touch-h5]_&>button]:min-h-11'

function renderPermissionPreview(toolName: string, input: unknown) {
  const obj = (input && typeof input === 'object') ? input as Record<string, unknown> : {}
  const diff = toolDiffInput(toolName, obj)
  if (diff) return <DiffViewer {...diff} />

  if (toolName === 'Bash' && typeof obj.command === 'string') {
    return (
      <pre className={`flex min-w-0 gap-2 whitespace-pre-wrap ${INSET_BLOCK}`}>
        <span aria-hidden="true" className="shrink-0 select-none text-[var(--color-text-tertiary)]">$</span>
        <code className="min-w-0 font-mono">{obj.command}</code>
      </pre>
    )
  }

  return null
}

export function PermissionDialog({
  sessionId, requestId, requestInstanceId, toolName, input: rowInput, description: rowDescription,
  displayName, agentId, markerWhenPending = false,
}: Props) {
  const respondToPermission = useChatStore((s) => s.respondToPermission)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const targetSessionId = sessionId ?? activeTabId
  const pendingPermission = useChatStore((s) => {
    const pending = targetSessionId ? getPendingPermission(s.sessions[targetSessionId], requestId) : undefined
    if (!pending || pending.toolName !== toolName) return undefined
    return requestInstanceId && requestInstanceId !== pending.requestInstanceId ? undefined : pending
  })
  const offer = useChatStore(state => targetSessionId ? getRuntimeApproval(state.sessions[targetSessionId], requestId) : undefined)
  const choices = pendingPermission && permissionChoices(pendingPermission, offer)
  const approvalKey = JSON.stringify([
    targetSessionId, requestId, requestInstanceId ?? pendingPermission?.requestInstanceId, offer?.runId, offer?.seq,
  ])
  const liveCard = pendingPermission && (pendingPermission.requestInstanceId || choices?.runtime) ? pendingPermission : undefined
  const input = liveCard ? liveCard.input : rowInput
  const description = liveCard ? liveCard.description : rowDescription
  const t = useTranslation()
  const isPending = Boolean(pendingPermission)
  const [showRaw, setShowRaw] = useState(false)
  const source = pendingPermission ?? { displayName, agentId, requestId }
  const owner = connectionSignal()
  const workspace = getPhoneWorkspace()
  const disabled = useChatStore(state => !targetSessionId || !pendingPermission ||
    getActionablePermission(state.sessions[targetSessionId], requestId) !== pendingPermission)
  const canDecide = () => {
    if (!targetSessionId || disabled || owner.aborted || workspace !== getPhoneWorkspace()) return false
    if (workspace && (!workspace.connected || useTabStore.getState().activeTabId !== targetSessionId)) return false
    const live = useChatStore.getState().sessions[targetSessionId]
    return getActionablePermission(live, requestId) === pendingPermission && getRuntimeApproval(live, requestId) === offer
  }

  if (isExitPlanModeTool(toolName) && !choices?.runtime) {
    return (
      <ExitPlanModePermissionDialog
        key={approvalKey}
        actor={permissionSource(source)}
        canDecide={canDecide}
        disabled={disabled}
        sessionId={targetSessionId}
        requestId={requestId}
        input={input}
        description={description}
        pendingPermission={pendingPermission}
        markerWhenPending={markerWhenPending}
      />
    )
  }

  const ToolIcon = PERMISSION_TOOL_ICONS[toolName] ?? Shield
  const details = extractToolDetails(toolName, input, t)
  const rawInput = typeof input === 'string' ? input : JSON.stringify(input, null, 2)
  const preview = renderPermissionPreview(toolName, input)
  const title = getPermissionTitle(toolName, input, t, source.displayName, source.agentId)
  const allowRawToggle = !preview
  const permissionContext = (details.primary || description || toolName).slice(0, 160)

  if (isPending && markerWhenPending) {
    return <PendingDecisionMarker title={title} />
  }

  if (!pendingPermission || !choices) {
    return (
      <div role="group" aria-label={`${title}: ${permissionContext}`} className={RESOLVED_ROW}>
        <ToolIcon aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {details.primary ? (
          <span className="hidden min-w-0 max-w-[45%] truncate font-mono text-xs text-[var(--color-text-tertiary)] sm:block" title={details.primary}>
            {details.primary}
          </span>
        ) : null}
        <Badge icon={<Check aria-hidden="true" size={12} strokeWidth={2} />}>
          {t('permission.responded')}
        </Badge>
      </div>
    )
  }

  return (
    <PendingApproval
      key={approvalKey}
      icon={ToolIcon}
      title={title}
      label={`${title}: ${permissionContext}`}
      request={pendingPermission}
    >
      <div className="min-w-0 space-y-1.5">
        {source.displayName && !source.agentId && (
          <p className="break-all font-mono text-xs text-[var(--color-text-secondary)]">{requestId}</p>
        )}
        {description && description !== details.secondary && (
          <p className="text-[13px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">{description}</p>
        )}
        {preview ? (
          <div className="space-y-2">
            {details.primary && toolName !== 'Bash' ? (
              <div className="flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2 font-mono text-xs text-[var(--color-text-secondary)]">
                <Folder aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
                <span className="truncate">{details.primary}</span>
              </div>
            ) : null}
            {preview}
          </div>
        ) : details.primary ? (
          <div className="flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2 font-mono text-xs text-[var(--color-text-secondary)]">
            {toolName === 'Glob' || toolName === 'Grep'
              ? <Search aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
              : <Folder aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />}
            <span className="truncate">{details.primary}</span>
          </div>
        ) : null}

        {details.secondary && (
          <p className="text-[13px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">{details.secondary}</p>
        )}

        {allowRawToggle && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowRaw(!showRaw)}
            aria-expanded={showRaw}
            className="-ml-2 [[data-touch-h5]_&]:min-h-11"
            icon={showRaw
              ? <ChevronUp aria-hidden="true" size={14} strokeWidth={1.75} />
              : <ChevronDown aria-hidden="true" size={14} strokeWidth={1.75} />}
          >
            {showRaw ? t('permission.hideDetails') : t('permission.showFullInput')}
          </Button>
        )}

        {allowRawToggle && showRaw && (
          <pre className={`max-h-[220px] overflow-auto whitespace-pre-wrap ${INSET_BLOCK}`}>
            {rawInput}
          </pre>
        )}
      </div>

      <div className={DECISION_ROW}>
        {choices.allow && (
          <Button
            variant="primary"
            size="base"
            aria-label={`${t('permission.allow')}: ${permissionContext}`}
            disabled={disabled}
            onClick={() => targetSessionId && canDecide() && respondToPermission(targetSessionId, requestId, true)}
          >
            {t('permission.allow')}
          </Button>
        )}
        {choices.alwaysLabel !== null && (
          <Button
            variant="ghost"
            size="base"
            className="min-h-min max-w-full py-1.5 text-left [overflow-wrap:anywhere]"
            aria-label={`${choices.alwaysLabel ?? t('permission.allowForSession')}: ${permissionContext}`}
            disabled={disabled}
            onClick={() => targetSessionId && canDecide() && respondToPermission(targetSessionId, requestId, true, { rule: 'always' })}
          >
            {choices.alwaysLabel ?? t('permission.allowForSession')}
          </Button>
        )}
        {choices.deny && (
          <Button
            variant="secondary"
            size="base"
            className="ml-auto"
            aria-label={`${t('permission.deny')}: ${permissionContext}`}
            disabled={disabled}
            onClick={() => targetSessionId && canDecide() && respondToPermission(targetSessionId, requestId, false)}
          >
            {t('permission.deny')}
          </Button>
        )}
      </div>
    </PendingApproval>
  )
}

function ExitPlanModePermissionDialog({
  actor,
  canDecide,
  disabled,
  sessionId,
  requestId,
  input,
  description,
  pendingPermission,
  markerWhenPending,
}: {
  sessionId?: string | null
  requestId: string
  input: unknown
  description?: string
  pendingPermission?: PendingPermission
  actor?: string
  canDecide: () => boolean
  disabled: boolean
  markerWhenPending: boolean
}) {
  const respondToPermission = useChatStore((s) => s.respondToPermission)
  const t = useTranslation()
  const isPending = Boolean(pendingPermission)
  const title = [t('permission.planReadyTitle'), actor].filter(Boolean).join(' · ')
  const [feedback, setFeedback] = useState('')
  // null = execute on the planning model (unchanged); non-null = the staged
  // execution-model switch sent with the approval as runtimeOverride.
  const [executionRuntime, setExecutionRuntime] = useState<RuntimeSelection | null>(null)
  const sessionRuntimeSelection = useSessionRuntimeStore((state) =>
    sessionId ? state.selections[sessionId] : undefined,
  )
  const providers = useProviderStore((state) => state.providers)
  const activeProviderId = useProviderStore((state) => state.activeId)
  const activeProviderName = useSettingsStore((state) => state.activeProviderName)
  const currentModel = useSettingsStore((state) => state.currentModel)
  const currentRuntime = sessionRuntimeSelection ?? resolveDefaultRuntimeSelection(
    activeProviderId,
    activeProviderName,
    providers,
    currentModel?.id,
  )
  const preview = extractPlanPreview(input)
  const permissionUpdates = buildPromptPermissionUpdates(preview.allowedPrompts)
  const trimmedFeedback = feedback.trim()

  // The chip edits no effort level (the controlled selector hides that popover
  // without a runtimeKey), so any effortLevel on the selection is a
  // normalization artifact — strip it and let the server apply the target
  // provider's default instead of forcing the restart path.
  const handleExecutionRuntimeChange = (selection: RuntimeSelection) => {
    if (!canDecide()) return
    const unchanged =
      selection.providerId === currentRuntime.providerId &&
      selection.modelId === currentRuntime.modelId
    setExecutionRuntime(unchanged ? null : selection)
  }

  const approve = (options?: { permissionUpdates?: PermissionUpdate[] }) => {
    if (!sessionId) return
    if (!canDecide()) return
    respondToPermission(sessionId, requestId, true, {
      ...options,
      ...(executionRuntime
        ? {
            runtimeOverride: {
              providerId: executionRuntime.providerId,
              modelId: executionRuntime.modelId,
            },
          }
        : {}),
    })
  }

  // Without an explicit mode the CLI resumes with whatever the session had
  // before planning, falling back to `default` when there was nothing to
  // restore (a session launched in plan mode) — which is why implementation
  // used to start by asking for every tool. Approving with a mode pins it.
  const approveWithMode = (mode: PlanApprovalMode) => {
    approve({ permissionUpdates: buildPlanApprovalPermissionUpdates(mode, preview.allowedPrompts) })
  }

  if (isPending && markerWhenPending) {
    return <PendingDecisionMarker title={title} />
  }

  if (!pendingPermission) {
    return (
      <div className={RESOLVED_ROW}>
        <ListChecks aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <Badge icon={<Check aria-hidden="true" size={12} strokeWidth={2} />}>
          {t('permission.responded')}
        </Badge>
      </div>
    )
  }

  return (
    <PendingApproval icon={ListChecks} title={title} request={pendingPermission}>
      <div className="min-w-0 space-y-2 border-t border-[var(--color-border)] pt-2.5">
        {description ? (
          <p className="text-[13px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">{description}</p>
        ) : null}
        <PlanPreviewCard
          embedded
          title={t('permission.planPreviewTitle')}
          plan={preview.plan}
          filePath={preview.filePath}
          allowedPrompts={preview.allowedPrompts}
          requestedPermissionsTitle={t('permission.planRequestedPermissions')}
          emptyLabel={t('permission.planEmpty')}
        />
        <TextArea
          aria-label={t('permission.planFeedbackPlaceholder')}
          disabled={disabled}
          value={feedback}
          onChange={(event) => canDecide() && setFeedback(event.target.value)}
          placeholder={t('permission.planFeedbackPlaceholder')}
          rows={3}
          className="min-h-[72px] resize-y"
        />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] text-[var(--color-text-secondary)]">
            {t('permission.planExecutionModel')}
          </span>
          <div
            className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)]"
            data-testid="plan-execution-model"
          >
            <ModelSelector
              compact
              disabled={disabled}
              ariaLabel={t('permission.planExecutionModel')}
              runtimeSelection={executionRuntime ?? currentRuntime}
              onRuntimeSelectionChange={handleExecutionRuntimeChange}
            />
            {executionRuntime ? (
              <span className="px-1.5 text-xs text-[var(--color-text-secondary)]">
                {t('permission.planExecutionModelPending')}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className={DECISION_ROW}>
        <Button
          variant="primary"
          size="base"
          disabled={disabled}
          onClick={() => approve(permissionUpdates.length ? { permissionUpdates } : undefined)}
        >
          {t('permission.planApprove')}
        </Button>
        <Button
          variant="ghost"
          size="base"
          disabled={disabled}
          onClick={() => approveWithMode('acceptEdits')}
        >
          {t('permission.planApproveAcceptEdits')}
        </Button>
        <Button
          variant="danger-ghost"
          size="base"
          icon={<TriangleAlert aria-hidden="true" size={14} strokeWidth={1.75} />}
          title={t('permMode.badge.risky')}
          disabled={disabled}
          onClick={() => approveWithMode('bypassPermissions')}
        >
          {t('permission.planApproveBypass')}
        </Button>
        <Button
          variant="secondary"
          size="base"
          className="ml-auto"
          disabled={disabled}
          onClick={() => sessionId && canDecide() && respondToPermission(sessionId, requestId, false, trimmedFeedback ? { denyMessage: trimmedFeedback } : undefined)}
        >
          {t('permission.planKeepPlanning')}
        </Button>
      </div>
    </PendingApproval>
  )
}
