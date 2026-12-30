import { useId, useMemo, useState, type FormEvent } from 'react'
import { ArrowUp, ListChecks, MessageCircleQuestion, Shield } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { getPendingPermission, listPendingPermissions, permissionSource, useChatStore, type PendingPermission } from '../../stores/chatStore'
import { AskUserQuestion } from './AskUserQuestion'
import { PermissionDialog } from './PermissionDialog'
import { isExitPlanModeTool } from './PlanModePreview'
import { PERMISSION_TOOL_ICONS, extractToolDetails, getPermissionTitle } from './permissionPresentation'

type DecisionKind = 'tool' | 'plan' | 'question'

function kindOf(request: PendingPermission): DecisionKind {
  if (request.toolName === 'AskUserQuestion') return 'question'
  if (isExitPlanModeTool(request.toolName)) return 'plan'
  return 'tool'
}

function firstQuestionText(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const questions = (input as { questions?: unknown }).questions
  if (!Array.isArray(questions)) return ''
  const first = questions[0] as { question?: unknown } | undefined
  return typeof first?.question === 'string' ? first.question : ''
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
export function MobileApprovalDock({ sessionId }: { sessionId: string }) {
  const t = useTranslation()
  const session = useChatStore((state) => state.sessions[sessionId])
  const pending = useMemo(() => listPendingPermissions(session), [session])
  const currentIndex = Math.max(0, pending.findIndex(request => !request.submitting))
  const current = pending[currentIndex]
  if (!current) return null

  const kind = kindOf(current)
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

  return (
    <div
      data-testid="mobile-approval-dock"
      data-kind={kind}
      role="region"
      aria-label={title}
      className="flex flex-col gap-2.5 rounded-[var(--radius-xl)] border border-[var(--color-warning)] bg-[var(--color-warning-container)] p-3 shadow-[var(--shadow-raised)]"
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
      </div>

      {current.approvalError && (
        <p role="alert" className="text-sm text-[var(--color-error)]">{t(current.approvalError)}</p>
      )}
      <MobileApprovalActions
        key={JSON.stringify([sessionId, current.requestId, current.requestInstanceId])}
        sessionId={sessionId}
        current={current}
        kind={kind}
        title={title}
      />
    </div>
  )
}

// Remount the controls with their draft so a press begun on the previous
// request cannot finish on the next one. The dock itself stays mounted.
function MobileApprovalActions({ sessionId, current, kind, title }: {
  sessionId: string
  current: PendingPermission
  kind: DecisionKind
  title: string
}) {
  const t = useTranslation()
  const respondToPermission = useChatStore((state) => state.respondToPermission)
  const [detailOpen, setDetailOpen] = useState(false)
  const [reasonOpen, setReasonOpen] = useState(false)
  const [reason, setReason] = useState('')
  const reasonId = useId()
  const detailLabel = t(kind === 'question' && !current.submitting ? 'mobile.approval.answer' : 'mobile.approval.viewDetails')
  const canDecide = () => !current.submitting &&
    getPendingPermission(useChatStore.getState().sessions[sessionId], current.requestId) === current
  const submitReason = (event: FormEvent) => {
    event.preventDefault()
    const message = reason.trim()
    if (!canDecide() || !message) return
    respondToPermission(sessionId, current.requestId, false, { denyMessage: message })
  }

  return (
    <>
      {kind === 'tool' ? (
        <>
          <div className="grid grid-cols-[1fr_1.4fr] gap-2">
            <Button
              variant="secondary"
              size="lg"
              block
              disabled={current.submitting}
              onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, false)}
            >
              {t('permission.deny')}
            </Button>
            <Button
              variant="primary"
              size="lg"
              block
              disabled={current.submitting}
              onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, true)}
            >
              {t('permission.allow')}
            </Button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button variant="ghost" size="md" onClick={() => setDetailOpen(true)}>
              {detailLabel}
            </Button>
            {current.allowAlwaysLabel !== null && (
              <Button
                variant="ghost"
                size="md"
                disabled={current.submitting}
                onClick={() => canDecide() && respondToPermission(sessionId, current.requestId, true, { rule: 'always' })}
              >
                {current.allowAlwaysLabel ?? t('permission.allowForSession')}
              </Button>
            )}
          </div>
          {reasonOpen ? (
            <form onSubmit={submitReason} className="flex items-center gap-2">
              <label htmlFor={reasonId} className="sr-only">{t('mobile.approval.reasonLabel')}</label>
              <Input
                size="xl"
                containerClassName="flex-1"
                id={reasonId}
                disabled={current.submitting}
                value={reason}
                autoFocus
                onChange={(event) => setReason(event.target.value)}
                placeholder={t('mobile.approval.reasonPlaceholder')}
              />
              <Button
                type="submit"
                variant="accent"
                size="lg"
                shape="circle"
                disabled={current.submitting || !reason.trim()}
                aria-label={t('mobile.approval.denyWithReason')}
                className="h-11 w-11 shrink-0"
                icon={<ArrowUp size={18} strokeWidth={2} aria-hidden="true" />}
              />
            </form>
          ) : (
            <button
              type="button"
              disabled={current.submitting}
              onClick={() => setReasonOpen(true)}
              className="min-h-9 text-center text-[12px] text-[var(--color-text-tertiary)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
            >
              {t('mobile.approval.denyWithReasonHint')}
            </button>
          )}
        </>
      ) : (
        <Button variant="primary" size="lg" block onClick={() => setDetailOpen(true)}>
          {kind === 'plan' && !current.submitting ? t('mobile.approval.reviewPlan') : detailLabel}
        </Button>
      )}

      <MobileBottomSheet
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={kind === 'plan' ? title : detailLabel}
        ariaLabel={title}
        closeLabel={t('common.close')}
        testId="mobile-approval-sheet"
        tall
        contentClassName="p-3"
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
