import { memo, useMemo } from 'react'
import { ListChecks, MessageSquarePlus } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import { disclosureKeyFor } from '@/lib/disclosureMemory'
import { reviewReply, type ReplyCheck } from '@/lib/replyChecks'
import type { ExpertiseTurn } from '@/lib/turnCompletion'
import { useChatStore } from '@/stores/chatStore'
import { useExpertiseStore } from '@/stores/expertiseStore'
import { ResearchCitations } from './ResearchCitations'
import { ReviewSection } from './ReviewSection'

type Props = {
  sessionId: string
  reply: string
  turn: ExpertiseTurn
}

type Translate = ReturnType<typeof useTranslation>
const MAX_ROWS = 40

function category(check: ReplyCheck, t: Translate) {
  if (check.kind === 'ratio') return t('expertise.checks.ratios')
  if (check.kind === 'characters' || check.kind === 'words') return t('expertise.checks.length')
  return t('expertise.checks.commands')
}

function describe(check: ReplyCheck, t: Translate) {
  switch (check.kind) {
    case 'ratio': {
      const { fraction, reported, expected } = check
      if (!expected) return t('expertise.checks.zero', { fraction, reported })
      const calculated = fraction + (check.exact ? ' = ' : ' ≈ ') + expected
      return check.issue ? t('expertise.checks.mismatch', { calculated, reported }) : calculated
    }
    case 'characters':
    case 'words':
      return t(`expertise.checks.${check.kind}`, { count: check.count, limit: check.limit })
    case 'noCommand':
      return t('expertise.checks.noCommand')
    case 'command': {
      const result = t(check.failed ? 'expertise.checks.failed' : 'expertise.checks.returned', { tool: check.tool })
      return check.beforeEdit ? result + ' · ' + t('expertise.checks.beforeEdit') : result
    }
  }
}

function ReplyChecks({ sessionId, checks, disclosureKey }: {
  sessionId: string
  checks: ReplyCheck[]
  disclosureKey: string
}) {
  const t = useTranslation()
  const pending = checks.filter(check => check.issue)
  const items = pending.length ? [...pending, ...checks.filter(check => !check.issue)] : checks
  const topics = new Set((pending.length ? pending : checks).map(check => category(check, t)))
  const label = t(pending.length ? 'expertise.checks.pending' : 'expertise.checks.checked', {
    topics: [...topics].join(t('toolGroup.separator')),
  })
  function draftRevision() {
    // Include observations, never paste a shell command from the transcript.
    const findings = pending.slice(0, MAX_ROWS).map(check => '- ' + describe(check, t))
    useChatStore.getState().queueComposerInsertion(sessionId, {
      text: [t('expertise.checks.draftText'), ...new Set(findings)].join('\n'),
      appendParagraph: true,
    })
  }
  return (
    <ReviewSection disclosureKey={disclosureKey} label={label} icon={ListChecks} warning={!!pending.length}>
      <ul className="max-h-[320px] divide-y divide-[var(--color-border)] overflow-y-auto pr-1">
        {items.slice(0, MAX_ROWS).map((check, index) => (
          <li key={index} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-1.5">
            <span className={check.issue ? 'rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-1.5 text-[var(--color-on-warning-container)]' : undefined}>
              {category(check, t)}
            </span>
            {check.kind === 'command' && <code className="text-[var(--color-text-primary)]">{check.command}</code>}
            <span>{describe(check, t)}</span>
          </li>
        ))}
      </ul>
      {items.length > MAX_ROWS && <p>{t('expertise.checks.shown', { count: MAX_ROWS, total: items.length })}</p>}
      {pending.length > 0 && (
        <Button
          variant="secondary"
          size="sm"
          className="my-1"
          icon={<MessageSquarePlus size={13} strokeWidth={1.75} aria-hidden="true" />}
          onClick={draftRevision}
        >
          {t('expertise.checks.draft')}
        </Button>
      )}
    </ReviewSection>
  )
}

// MessageList rebuilds the turn map as new tokens arrive. Reuse a finished
// review until the actual prompt, source messages or closing reply change.
export const ExpertiseReview = memo(function ExpertiseReview({ sessionId, reply, turn }: Props) {
  const scope = useExpertiseStore(state => state.status === 'ready' ? state.scope : undefined)
  const checks = useMemo(() => scope === undefined ? [] : reviewReply(reply, turn), [scope, reply, turn])
  if (scope === undefined) return null
  const { prompt } = turn
  const key = disclosureKeyFor(sessionId, 'expertise', String(scope), prompt.transcriptMessageId ?? prompt.id)
  if (!key) return null
  return (
    <>
      {prompt.expertise?.ids.includes('research') && (
        <ResearchCitations key={key} disclosureKey={`citations:${key}`} sessionId={sessionId} reply={reply} turn={turn} />
      )}
      {checks.length > 0 && <ReplyChecks disclosureKey={`checks:${key}`} sessionId={sessionId} checks={checks} />}
    </>
  )
}, (previous, next) =>
  previous.sessionId === next.sessionId &&
  previous.reply === next.reply &&
  previous.turn.prompt === next.turn.prompt &&
  previous.turn.tools.length === next.turn.tools.length &&
  previous.turn.tools.every((tool, index) => tool === next.turn.tools[index]),
)
