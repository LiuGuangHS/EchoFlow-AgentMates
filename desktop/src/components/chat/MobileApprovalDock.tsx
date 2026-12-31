import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowUp, ListChecks, MessageCircleQuestion, Shield } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { connectionSignal } from '../../api/connectionLifetime'
import { wsManager } from '../../api/websocket'
import { isFormComposing, pickerInputHandlers } from '../../lib/ime'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { pairedComputerUseRequests } from '../../lib/sessionAttention'
import { useTabStore } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'
import type { ComputerUsePermissionRequest, ComputerUsePermissionResponse } from '../../types/chat'
import {
  approvalConnectionReady, getActionablePermission, getRuntimeApproval, listPendingPermissions,
  permissionChoices, permissionSource, useChatStore, type PendingPermission,
} from '../../stores/chatStore'
import { AskUserQuestion } from './AskUserQuestion'
import { PermissionDialog } from './PermissionDialog'
import { isExitPlanModeTool } from './PlanModePreview'
import { PERMISSION_TOOL_ICONS, extractToolDetails, getPermissionTitle } from './permissionPresentation'

type DecisionKind = 'tool' | 'plan' | 'question'

// The sheet is portaled outside the dock. Long approval scopes need to grow
// beyond the standard button height on both surfaces.
const APPROVAL_ACTIONS = '[overflow-wrap:anywhere] [&_.workbench-multiline]:h-auto [&_.workbench-multiline]:min-h-11 [&_.workbench-multiline]:max-w-full'

function firstQuestionText(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const questions = (input as { questions?: unknown }).questions
  if (!Array.isArray(questions)) return ''
  const first = questions[0] as { question?: unknown } | undefined
  return typeof first?.question === 'string' ? first.question : ''
}

// Only the legacy refusal frame needs the requested app identities.
function computerUseDenial(requestId: string, request: ComputerUsePermissionRequest): ComputerUsePermissionResponse | undefined {
  if (request?.requestId !== requestId || !Array.isArray(request.apps)) return
  const denied: ComputerUsePermissionResponse['denied'] = []
  for (const app of request.apps) {
    const bundleId = app?.resolved?.bundleId ?? app?.requestedName
    if (typeof bundleId !== 'string' || !bundleId.trim()) return
    denied.push({ bundleId, reason: 'user_denied' })
  }
  return {
    granted: [], denied, userConsented: false,
    flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
  }
}

/** This request can arrive without a tool approval, including on a wide phone. */
export function PairedComputerUseNotice({ sessionId }: { sessionId: string }) {
  const t = useTranslation()
  const noticeId = useId()
  const workspace = getPhoneWorkspace()
  const owner = connectionSignal()
  const session = useChatStore(state => state.sessions[sessionId])
  const requests = pairedComputerUseRequests(session)
  if (!requests.length) return null

  function currentSession() {
    if (owner.aborted || workspace !== getPhoneWorkspace() || useTabStore.getState().activeTabId !== sessionId) return
    const live = useChatStore.getState().sessions[sessionId]
    if (live?.connectionState === 'connected') return live
  }

  function refresh() {
    if (!pairedComputerUseRequests(currentSession()).some(item => requests.includes(item))) return
    try {
      if (!wsManager.isConnected(sessionId)) throw new Error('Session disconnected')
      wsManager.send(sessionId, { type: 'sync_state' })
    } catch {
      useUIStore.getState().addToast({ type: 'error', message: t('settings.computerUse.statusCheckFailed') })
    }
  }

  // When a team card shares this area its existing parent owns the scroll.
  const sharesWithTool = listPendingPermissions(session).length > 0
  return (
    <section
      aria-label={t('settings.computerUse.title')}
      className={`min-w-0 space-y-2 rounded-[var(--radius-xl)] border border-[var(--color-warning)] bg-[var(--color-warning-container)] p-3 text-sm text-[var(--color-on-warning-container)] ${APPROVAL_ACTIONS} ${
        sharesWithTool ? 'only:max-h-[min(440px,calc(var(--touch-h5-viewport-height,100dvh)*0.15))] only:overflow-y-auto only:overscroll-contain' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{t('settings.title')} › {t('settings.computerUse.title')}</h2>
        <Button variant="secondary" disabled={session?.connectionState !== 'connected'} onClick={refresh}>
          {t('settings.computerUse.recheckBtn')}
        </Button>
      </div>
      <p>{t('settings.computerUse.osPermTitle')} · {t('h5Settings.desktopOnly')}</p>
      <p>{t('settings.computerUse.enableRiskAllApps')}</p>
      {requests.map((pending, index) => {
        const { requestId, request, approvalError, submitting } = pending
        const errorId = approvalError ? `${noticeId}-error-${index}` : undefined
        const denial = computerUseDenial(requestId, request)
        const reason = typeof request?.reason === 'string' ? request.reason : ''
        return (
          <div key={JSON.stringify([sessionId, requestId, reason, denial?.denied])} className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {reason && <p>{reason}</p>}
              {approvalError ? (
                <p id={errorId} role="alert" className="text-[var(--color-error)]">{t(approvalError)}</p>
              ) : submitting && <p role="status">{t('trace.waitingForResult')}</p>}
            </div>
            <Button
              variant="secondary"
              className="shrink-0"
              aria-describedby={errorId}
              disabled={!denial || submitting || !approvalConnectionReady(session)}
              onClick={() => {
                const live = currentSession()
                if (!denial || submitting || !approvalConnectionReady(live) || !pairedComputerUseRequests(live).includes(pending)) return
                useChatStore.getState().respondToComputerUsePermission(sessionId, requestId, denial)
              }}
            >
              {t('permission.deny')}
            </Button>
          </div>
        )
      })}
    </section>
  )
}

/**
 * The phone's answer to "something is waiting for you": while a request is
 * open, this takes the composer's place at the bottom of the session, where
 * the thumb and the eye already are, and the transcript above stays readable.
 *
 * A tool request is answered here in one tap. Typing a reason denies it with
 * that reason, which is what a reply to a request means. A plan or a question
 * needs room to read, so the bar opens the full card in a sheet. Keep arrival
 * order among actionable requests, then show the oldest awaiting confirmation.
 */
export function MobileApprovalDock({ sessionId, stopButton }: { sessionId: string; stopButton?: ReactNode }) {
  const t = useTranslation()
  const session = useChatStore((state) => state.sessions[sessionId])
  const pending = useMemo(() => listPendingPermissions(session), [session])
  const currentIndex = Math.max(0, pending.findIndex(request => {
    if (request.submitting || request.sourceConflict) return false
    const choices = permissionChoices(request, getRuntimeApproval(session, request.requestId))
    return choices.allow || choices.deny || choices.question || !!choices.alwaysLabel
  }))
  const current = pending[currentIndex]
  if (!current) return null

  const offer = getRuntimeApproval(session, current.requestId)
  const choices = permissionChoices(current, offer)
  const kind = choices.question ? 'question' : !choices.runtime && isExitPlanModeTool(current.toolName) ? 'plan' : 'tool'
  const position = pending.length > 1 ? t('mobile.approval.position', { index: currentIndex + 1, total: pending.length }) : null

  let Icon = PERMISSION_TOOL_ICONS[current.toolName] ?? Shield
  let title: string
  let detail = ''
  if (kind === 'question') {
    Icon = MessageCircleQuestion
    title = t('mobile.approval.questionTitle')
    detail = firstQuestionText(current.input)
  } else if (kind === 'plan') {
    Icon = ListChecks
    title = t('permission.planReadyTitle')
    detail = current.description ?? ''
  } else {
    title = getPermissionTitle(current.toolName, current.input, t, current.displayName, current.agentId)
    detail = extractToolDetails(current.toolName, current.input, t).primary || current.description || current.toolName
  }

  const source = permissionSource(current)
  if (kind !== 'tool' && source) title += ` · ${source}`

  const maxHeight = pairedComputerUseRequests(session).length
    ? 'max-h-[calc(var(--touch-h5-viewport-height,100dvh)*0.3)]'
    : 'max-h-[calc(var(--touch-h5-viewport-height,100dvh)*0.4)]'
  return (
    <div
      data-testid="mobile-approval-dock"
      data-kind={kind}
      role="region"
      aria-label={title}
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--radius-xl)] border border-[var(--color-warning)] bg-[var(--color-warning-container)] shadow-[var(--shadow-raised)] ${maxHeight} ${APPROVAL_ACTIONS}`}
    >
      <MobileApprovalActions
        key={JSON.stringify([sessionId, current.requestId, current.requestInstanceId, offer?.runId, offer?.seq])}
        sessionId={sessionId}
        current={current}
        choices={choices}
        kind={kind}
        title={title}
        disabled={!approvalConnectionReady(session) || !!current.submitting || !!current.sourceConflict}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container-lowest)] text-[var(--color-on-warning-container)]">
            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="min-w-0 flex-1 break-words text-[14px] font-semibold leading-5 text-[var(--color-text-primary)]">{title}</h2>
              {position ? (
                <span className="shrink-0 text-[12px] tabular-nums text-[var(--color-on-warning-container)]">{position}</span>
              ) : null}
            </div>
            {kind === 'tool' && current.displayName && !current.agentId && (
              <p className="break-all font-mono text-xs text-[var(--color-text-secondary)]">{current.requestId}</p>
            )}
            {detail ? (
              <p
                className={`mt-0.5 line-clamp-2 break-words text-[12px] leading-[1.5] text-[var(--color-text-secondary)] ${
                  kind === 'tool' ? 'font-mono' : ''
                }`}
              >
                {detail}
              </p>
            ) : null}
          </div>
          {stopButton}
        </div>
      </MobileApprovalActions>
    </div>
  )
}

// Remount the controls with their draft so a press begun on the previous
// request cannot finish on the next one. The dock itself stays mounted.
function MobileApprovalActions({ sessionId, current, choices, kind, title, disabled, children }: {
  sessionId: string
  current: PendingPermission
  choices: ReturnType<typeof permissionChoices>
  kind: DecisionKind
  title: string
  disabled: boolean
  children: ReactNode
}) {
  const t = useTranslation()
  const respondToPermission = useChatStore((state) => state.respondToPermission)
  const [detailOpen, setDetailOpen] = useState(false)
  const [reasonOpen, setReasonOpen] = useState(false)
  const [reason, setReason] = useState('')
  const reasonId = useId()
  const errorId = useId()
  const describedBy = current.approvalError ? errorId : undefined
  const detailLabel = t(kind === 'question' && !current.submitting ? 'mobile.approval.answer' : 'mobile.approval.viewDetails')
  const workspace = getPhoneWorkspace()
  const owner = connectionSignal()
  const canDecide = () => {
    if (disabled || owner.aborted || workspace !== getPhoneWorkspace()) return false
    if (workspace && (!workspace.connected || useTabStore.getState().activeTabId !== sessionId)) return false
    const live = useChatStore.getState().sessions[sessionId]
    return getActionablePermission(live, current.requestId) === current &&
      (!choices.runtime || getRuntimeApproval(live, current.requestId) === current.runtimeApproval)
  }
  const submitReason = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isFormComposing(event.currentTarget)) return
    const message = reason.trim()
    if (choices.runtime || !canDecide() || !message) return
    respondToPermission(sessionId, current.requestId, false, { denyMessage: message })
  }

  return (
    <>
      <div
        role="group"
        aria-label={title}
        aria-describedby={describedBy}
        className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain p-3"
      >
        {children}
        {current.approvalError && (
          <p id={errorId} role="alert" className="text-sm text-[var(--color-error)]">{t(current.approvalError)}</p>
        )}
        {kind === 'tool' ? (
          <>
            {(choices.deny || choices.allow) && (
              <div className={choices.deny && choices.allow ? 'grid grid-cols-[1fr_1.4fr] gap-2' : undefined}>
                {choices.deny && (
                  <Button
                    variant="secondary"
                    size="lg"
                    block
                    disabled={disabled}
                    aria-describedby={describedBy}
                    onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, false)}
                  >
                    {t('permission.deny')}
                  </Button>
                )}
                {choices.allow && (
                  <Button
                    variant="primary"
                    size="lg"
                    block
                    disabled={disabled}
                    aria-describedby={describedBy}
                    onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, true)}
                  >
                    {t('permission.allow')}
                  </Button>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <Button variant="ghost" size="md" onClick={() => setDetailOpen(true)}>
                {detailLabel}
              </Button>
              {choices.alwaysLabel !== null && (
                <Button
                  variant="ghost"
                  size="md"
                  disabled={disabled}
                  aria-describedby={describedBy}
                  onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, true, { rule: 'always' })}
                >
                  {choices.alwaysLabel ?? t('permission.allowForSession')}
                </Button>
              )}
            </div>
            {!choices.runtime && !reasonOpen && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => setReasonOpen(true)}
                className="min-h-11 w-full text-center text-[12px] text-[var(--color-text-tertiary)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              >
                {t('mobile.approval.denyWithReasonHint')}
              </button>
            )}
          </>
        ) : (
          <Button variant="primary" size="lg" block aria-describedby={describedBy} onClick={() => setDetailOpen(true)}>
            {kind === 'plan' && !current.submitting ? t('mobile.approval.reviewPlan') : detailLabel}
          </Button>
        )}
      </div>
      {kind === 'tool' && !choices.runtime && reasonOpen && (
        <form onSubmit={submitReason} className="flex min-w-0 shrink-0 items-center gap-2 px-3 pb-1">
          <label htmlFor={reasonId} className="sr-only">{t('mobile.approval.reasonLabel')}</label>
          <Input
            size="xl"
            containerClassName="flex-1"
            id={reasonId}
            aria-describedby={describedBy}
            disabled={disabled}
            value={reason}
            autoFocus
            onChange={(event) => setReason(event.target.value)}
            {...pickerInputHandlers({})}
            placeholder={t('mobile.approval.reasonPlaceholder')}
          />
          <Button
            type="submit"
            variant="accent"
            size="lg"
            shape="circle"
            disabled={disabled || !reason.trim()}
            aria-label={t('mobile.approval.denyWithReason')}
            aria-describedby={describedBy}
            className="h-11 w-11 shrink-0"
            icon={<ArrowUp size={18} strokeWidth={2} aria-hidden="true" />}
          />
        </form>
      )}

      <MobileBottomSheet
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={kind === 'plan' ? <span className="line-clamp-2 [overflow-wrap:anywhere]">{title}</span> : detailLabel}
        ariaLabel={title}
        closeLabel={t('common.close')}
        testId="mobile-approval-sheet"
        tall
        contentClassName={`overscroll-contain p-3 ${APPROVAL_ACTIONS}`}
      >
        {kind === 'question' ? (
          <AskUserQuestion sessionId={sessionId} requestId={current.requestId}
            requestInstanceId={current.requestInstanceId}
            agentId={current.agentId} displayName={current.displayName}
            toolUseId={current.toolUseId ?? current.requestId} input={current.input} />
        ) : (
          <PermissionDialog
            sessionId={sessionId}
            requestId={current.requestId}
            requestInstanceId={current.requestInstanceId}
            toolName={current.toolName}
            input={current.input}
            description={current.description}
            displayName={current.displayName}
            agentId={current.agentId}
          />
        )}
      </MobileBottomSheet>
    </>
  )
}
