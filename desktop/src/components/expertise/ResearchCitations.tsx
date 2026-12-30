import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { BookOpen, MessageSquarePlus, Search } from 'lucide-react'
import { connectionSignal } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { DetailCopyButton } from '@/components/chat/ChatDetailActions'
import { useTranslation } from '@/i18n'
import { lookupCrossref, type CrossrefResult } from '@/lib/crossref'
import { openPreviewLink } from '@/lib/openPreviewLink'
import { classifyPreviewLink } from '@/lib/previewLinkRouter'
import { reviewResearchCitations, type ResearchCitation } from '@/lib/researchCitations'
import type { ExpertiseTurn } from '@/lib/turnCompletion'
import { basenameOf } from '@/lib/workspace/types'
import { useChatStore } from '@/stores/chatStore'
import { ReviewSection } from './ReviewSection'

type Props = {
  disclosureKey: string
  sessionId: string
  reply: string
  turn: ExpertiseTurn
}

type Registrations = Record<string, CrossrefResult>

// Both a virtual scroll and transcript hydration can replace an entire row.
// Keep recent public metadata under the stable review ID for this connection.
const MAX_SAVED_REVIEWS = 32
const registrations = new WeakMap<AbortSignal, Map<string, Registrations>>()

function rememberReview(connection: AbortSignal, key: string, records: Registrations) {
  const saved = registrations.get(connection) ?? new Map<string, Registrations>()
  saved.delete(key)
  if (saved.size >= MAX_SAVED_REVIEWS) saved.delete(saved.keys().next().value!)
  saved.set(key, records)
  registrations.set(connection, saved)
}

function SourceLabel({ source, sessionId }: {
  source: NonNullable<ResearchCitation['source']>
  sessionId: string
}) {
  const t = useTranslation()
  if (source.type !== 'file') return <span>{t(`expertise.citations.${source.type}`)}</span>
  const label = `${basenameOf(source.path)}:${source.line}`
  if (classifyPreviewLink(source).kind !== 'file-preview') return <span title={source.path}>{label}</span>
  return (
    <Button
      variant="link"
      size="sm"
      className="min-w-0 max-w-full"
      title={source.path}
      onClick={() => openPreviewLink({ path: source.path, line: source.line }, sessionId)}
    >
      <span className="truncate">{label}</span>
    </Button>
  )
}

function Registration({ result }: { result: CrossrefResult }) {
  const t = useTranslation()
  if (result.status !== 'found') return <span>{t(`expertise.citations.crossref.${result.status}`)}</span>
  return (
    <span>
      {t('expertise.citations.crossref.source')} · <span className="text-[var(--color-text-primary)]">{result.title}</span>
      {result.year && ` (${result.year})`}
    </span>
  )
}

type Lookup = {
  records: Registrations
  checking?: string
  onLookup: (doi: string) => void
  privacyId: string
}

function DoiLookup({ doi, lookup }: { doi: string; lookup: Lookup }) {
  const t = useTranslation()
  const { records, checking, onLookup, privacyId } = lookup
  const record = records[doi]
  return (
    <>
      {record?.status !== 'found' && (
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto shrink-0"
          icon={<Search size={13} strokeWidth={1.75} aria-hidden="true" />}
          aria-label={t('expertise.citations.lookupDoi', { doi })}
          aria-describedby={privacyId}
          disabled={!!checking}
          loading={checking === doi}
          onClick={() => onLookup(doi)}
        >
          {t('expertise.citations.lookup')}
        </Button>
      )}
      <div className="w-full empty:sr-only" aria-live="polite">{record && <Registration result={record} />}</div>
    </>
  )
}

function CitationRow({ citation, sessionId, partial, lookup, comparisonDoi }: {
  citation: ResearchCitation
  sessionId: string
  partial: boolean
  lookup: Lookup
  comparisonDoi?: string
}) {
  const t = useTranslation()
  const { value, kind, source, labelDoi, suggestion } = citation
  const missing = partial ? t('expertise.citations.unchecked') : t('expertise.citations.unmatched')
  const warning = 'rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-1.5 text-[var(--color-on-warning-container)]'
  return (
    <li className="py-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 text-[13px] text-[var(--color-text-primary)]">{value}</span>
        {source && source.type !== 'prompt'
          ? <SourceLabel source={source} sessionId={sessionId} />
          : <span className={warning}>{source ? t('expertise.citations.prompt') : missing}</span>}
        {kind === 'doi' && <DoiLookup doi={value} lookup={lookup} />}
      </div>
      {(suggestion || labelDoi) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {labelDoi && <span className={warning}>{t('expertise.citations.labelMismatch', { doi: labelDoi })}</span>}
          {suggestion && (
            <>
              <span>{t('expertise.citations.similar', { doi: suggestion.value })}</span>
              <SourceLabel source={suggestion.source} sessionId={sessionId} />
            </>
          )}
          {comparisonDoi && <DoiLookup doi={comparisonDoi} lookup={lookup} />}
        </div>
      )}
    </li>
  )
}

export function ResearchCitations({ sessionId, reply, turn, disclosureKey }: Props) {
  const t = useTranslation()
  const privacyId = useId()
  const { citations, partial, materialOnly } = useMemo(() => reviewResearchCitations(reply, turn), [reply, turn])
  const connection = connectionSignal()
  const [records, setRecords] = useState<Registrations>(() => registrations.get(connection)?.get(disclosureKey) ?? {})
  const [checking, setChecking] = useState<string>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function lookUp(doi: string) {
    if (request.current || connection.aborted) return
    const controller = new AbortController()
    // The lookup may still be waiting behind another answer's request.
    const cancel = () => controller.abort()
    connection.addEventListener('abort', cancel, { once: true })
    request.current = controller
    setChecking(doi)
    try {
      const result = await lookupCrossref(doi, controller.signal)
      if (controller.signal.aborted || connection.aborted) return
      const updated = { ...records, [doi]: result }
      if (result.status === 'found' || result.status === 'missing') {
        rememberReview(connection, disclosureKey, updated)
      }
      setRecords(updated)
    } finally {
      connection.removeEventListener('abort', cancel)
      request.current = null
      if (!controller.signal.aborted) setChecking(undefined)
    }
  }

  if (!citations.length && !partial) return null
  const pending: ResearchCitation[] = []
  const matched: ResearchCitation[] = []
  const lookup: Lookup = { records, checking, onLookup: lookUp, privacyId }
  const dois = new Set(citations.filter(item => item.kind === 'doi').map(item => item.value))
  const comparisons = new Map<ResearchCitation, string>()
  for (const item of citations) {
    // A suggested spelling or a conflicting link label may be the only
    // place the second DOI occurs. Give each distinct DOI one lookup.
    const other = item.labelDoi ?? item.suggestion?.value
    if (other && !dois.has(other)) {
      dois.add(other)
      comparisons.set(item, other)
    }
    if (!item.source || item.source.type === 'prompt' || item.labelDoi || records[item.value]?.status === 'missing') {
      pending.push(item)
    } else {
      matched.push(item)
    }
  }

  const total = citations.length
  let summary = t('expertise.citations.found', { total })
  if (materialOnly) summary = t('expertise.citations.material', { total })
  else if (partial) summary = t('expertise.citations.partial')
  else if (pending.some(item => item.source || item.labelDoi)) {
    summary = t('expertise.citations.pending', { count: pending.length, total })
  } else if (pending.length) {
    summary = t('expertise.citations.missing', { missing: pending.length, total })
  }

  const followUp = materialOnly ? citations : pending
  function draftFollowUp() {
    function registration(value: string) {
      const record = records[value]
      if (record?.status === 'found') {
        return ` · ${t('expertise.citations.crossref.source')} · ${JSON.stringify(record.title)}${record.year ? ' (' + record.year + ')' : ''}`
      }
      return record?.status === 'missing' ? ' · ' + t('expertise.citations.crossref.missing') : ''
    }
    const lines = followUp.map(({ value, labelDoi, suggestion }) => {
      const details = ['- ' + value + registration(value)]
      if (labelDoi) details.push(t('expertise.citations.labelMismatch', { doi: labelDoi }) + registration(labelDoi))
      if (suggestion) {
        const comparison = t('expertise.citations.similar', { doi: suggestion.value })
        details.push(comparison + registration(suggestion.value))
      }
      return details.join('\n  ')
    })
    useChatStore.getState().queueComposerInsertion(sessionId, {
      text: [t(materialOnly ? 'expertise.citations.requestSourcesText' : 'expertise.citations.draftText'), ...lines].join('\n'),
      appendParagraph: true,
    })
  }

  return (
    <ReviewSection disclosureKey={disclosureKey} label={summary} icon={BookOpen} warning={!!pending.length || partial}>
      {partial && <p>{t('expertise.citations.incomplete')}</p>}
      <ul className="max-h-[320px] divide-y divide-[var(--color-border)] overflow-y-auto pr-1">
        {[...pending, ...matched].map(item => (
          <CitationRow
            key={item.value}
            citation={item}
            sessionId={sessionId}
            partial={partial}
            lookup={lookup}
            comparisonDoi={comparisons.get(item)}
          />
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2 py-1">
        {[...dois].some(doi => records[doi]?.status !== 'found') && (
          <p id={privacyId}>{t('expertise.citations.privacy')}</p>
        )}
        {followUp.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <DetailCopyButton
              text={followUp.map(item => item.value).join('\n')}
              label={t(materialOnly ? 'expertise.citations.copyMaterial' : 'expertise.citations.copy')}
            />
            <Button
              variant="secondary"
              size="sm"
              icon={<MessageSquarePlus size={13} strokeWidth={1.75} aria-hidden="true" />}
              onClick={draftFollowUp}
            >
              {t(materialOnly ? 'expertise.citations.requestSources' : 'expertise.citations.draft')}
            </Button>
          </div>
        )}
      </div>
    </ReviewSection>
  )
}
