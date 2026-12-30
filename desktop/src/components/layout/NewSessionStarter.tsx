import { useId, useMemo } from 'react'
import {
  BookOpen, Bug, Calculator, ChartNoAxesCombined, CircleX, Eye, FilePenLine, Folder, Hammer,
  ListChecks, MessageSquare, NotebookPen, ScanSearch, SearchCode, TableProperties, type LucideIcon,
} from 'lucide-react'
import { includesPaperReproduction, type ExpertiseId } from '../../../../src/shared/expertise'
import { Button } from '@/components/ui/Button'
import { isTouchH5Document } from '@/lib/touchH5'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useChatStore } from '../../stores/chatStore'
import { resolveProjectDisplayName, useProjectDisplayNameRevision } from '../../stores/projectDisplayNameStore'
import { useSessionStore } from '../../stores/sessionStore'
import type { SessionListItem } from '../../types/session'
import { getSessionProjectKey, getSessionWorkspaceLabel, isSameOrChildPath } from './sidebarTaskGroups'

const RECENT_LIMIT = 3

type Suggestion = { icon: LucideIcon; key: TranslationKey; prompt?: TranslationKey }

/** Explicit keys, so a literal-only i18n scan sees every one of them. */
const SUGGESTIONS: readonly Suggestion[] = [
  { icon: SearchCode, key: 'empty.suggestion.explainRepo' },
  { icon: CircleX, key: 'empty.suggestion.fixTests' },
  { icon: Eye, key: 'empty.suggestion.reviewChanges' },
  { icon: Hammer, key: 'empty.suggestion.newFeature' },
]

const tasks: Record<ExpertiseId, [Suggestion, Suggestion]> = {
  research: [
    { icon: BookOpen, key: 'expertise.task.compare', prompt: 'expertise.task.comparePrompt' },
    { icon: ScanSearch, key: 'expertise.task.cite', prompt: 'expertise.task.citePrompt' },
  ],
  coding: [
    { icon: ListChecks, key: 'expertise.task.verify', prompt: 'expertise.task.verifyPrompt' },
    { icon: Bug, key: 'expertise.task.debug', prompt: 'expertise.task.debugPrompt' },
  ],
  'data-analysis': [
    { icon: Calculator, key: 'expertise.task.ratios', prompt: 'expertise.task.ratiosPrompt' },
    { icon: TableProperties, key: 'expertise.task.quality', prompt: 'expertise.task.qualityPrompt' },
  ],
  writing: [
    { icon: FilePenLine, key: 'expertise.task.revise', prompt: 'expertise.task.revisePrompt' },
    { icon: NotebookPen, key: 'expertise.task.abstract', prompt: 'expertise.task.abstractPrompt' },
  ],
}

function suggestionsFor(ids?: readonly ExpertiseId[]): readonly Suggestion[] {
  if (!ids?.length) return SUGGESTIONS
  // Give every selected method a place before adding secondary tasks.
  const suggestions = ids.map(id => tasks[id][0])
  if (includesPaperReproduction(ids)) {
    suggestions.unshift({ icon: ChartNoAxesCombined, key: 'expertise.task.reproduce', prompt: 'expertise.task.reproducePrompt' })
  }
  for (const id of ids) {
    if (suggestions.length >= SUGGESTIONS.length) break
    suggestions.push(tasks[id][1])
  }
  return suggestions
}

type Translate = ReturnType<typeof useTranslation>

export function NewSessionHeading({ project, compact, hasExpertise }: {
  project?: string | null
  compact: boolean
  hasExpertise?: boolean
}) {
  const t = useTranslation()
  return (
    <div className={`flex w-full items-center ${compact ? 'max-w-[360px] flex-col-reverse gap-3 text-center' : 'max-w-3xl justify-between gap-6 text-left'}`}>
      <div className="min-w-0">
        <h1 title={project || undefined} className={`line-clamp-2 text-balance font-semibold leading-[1.35] tracking-tight text-[var(--color-text-primary)] [overflow-wrap:anywhere] ${compact ? 'text-[22px]' : 'text-[26px]'}`}>
          {project ? t('empty.heroTitle', { project }) : t('empty.heroTitleNoProject')}
        </h1>
        <p className="mt-2 text-balance text-[14px] leading-6 text-[var(--color-text-tertiary)]">
          {t(hasExpertise ? 'expertise.task.hint' : 'empty.heroSubtitle')}
        </p>
      </div>
      <svg aria-hidden="true" viewBox="0 0 164 96" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
        className={`session-sheets shrink-0 ${compact ? 'h-16' : 'session-sheets--wide w-[148px]'}`}>
        <g className="session-sheets-terminal" transform="rotate(-15 53 66)">
          <rect x="17" y="20" width="63" height="59" rx="7" fill="var(--color-surface-container)" stroke="var(--color-outline)" />
          <path d="M27 34l5 4-5 4m9 0h6M27 53h27m-27 7h15" stroke="var(--color-text-tertiary)" />
        </g>
        <g className="session-sheets-document" transform="rotate(14 119 66)">
          <path d="M91 13h32l15 15v42q0 6-6 6H91q-6 0-6-6V19q0-6 6-6Z" fill="var(--color-surface)" stroke="var(--color-outline)" />
          <path d="M123 13v11q0 4 4 4h11" stroke="var(--color-outline)" />
          <path d="M96 39h30m-30 7h25m-25 7h29m-29 7h20" stroke="var(--color-border-strong)" />
        </g>
        <g className="session-sheets-editor" transform="rotate(-4 80 50)">
          <rect x="49" y="11" width="61" height="73" rx="7" fill="var(--color-brand-soft)" stroke="var(--color-brand)" />
          <path d="M49 26h61" stroke="var(--color-brand)" />
          <path d="M56 19h1m4 0h1m4 0h1" stroke="var(--color-brand)" strokeWidth="2.5" />
          <path d="m71 45-10 9 10 9m17-18 10 9-10 9m-5-23-7 28" stroke="var(--color-on-brand-soft)" strokeWidth="2.5" />
        </g>
      </svg>
    </div>
  )
}

export type NewSessionStarterProps = {
  /**
   * The project the new session will run in — a project root or work dir.
   * Recent sessions are drawn from it; null lists recent sessions anywhere.
   */
  projectPath: string | null | undefined
  /** Shown beside the recent-sessions heading. */
  projectLabel?: string | null
  /** The draft session on screen, which must not list itself as "recent". */
  excludeSessionId?: string | null
  expertise?: readonly ExpertiseId[]
  /** Puts a suggestion's text into the composer; the caller owns the draft. */
  onSuggestion: (text: string) => void
}

/**
 * What sits under the composer on a blank session (「素」, su-12): a row of
 * starter prompts and the last few sessions in the same project, so picking
 * up yesterday's thread is one click from the place a new one starts.
 */
export function NewSessionStarter({
  projectPath,
  projectLabel,
  excludeSessionId,
  expertise,
  onSuggestion,
}: NewSessionStarterProps) {
  const t = useTranslation()
  const sessions = useSessionStore((s) => s.sessions)
  const touch = isTouchH5Document()
  useProjectDisplayNameRevision()
  const recentTitleId = useId()

  const recent = useMemo(
    () => pickRecentSessions(sessions, projectPath ?? null, excludeSessionId ?? null),
    [excludeSessionId, projectPath, sessions],
  )

  const openSession = (session: SessionListItem) => {
    useSessionStore.getState().openHistoricalSession(session)
    useChatStore.getState().connectToSession(session.id)
  }

  return (
    <div data-testid="new-session-starter" className="w-full max-w-3xl">
      <div
        role="group"
        aria-label={t('empty.suggestions')}
        className="-mx-2 flex flex-wrap gap-x-1 gap-y-1"
      >
        {suggestionsFor(expertise).map(({ icon: Icon, key, prompt }) => (
          <Button
            key={key}
            variant="ghost"
            size="base"
            className={touch ? 'min-h-11' : undefined}
            icon={<Icon size={16} strokeWidth={1.75} className="text-[var(--color-text-tertiary)]" aria-hidden="true" />}
            onClick={() => onSuggestion(t(prompt ?? key))}
          >
            {t(key)}
          </Button>
        ))}
      </div>

      {recent.length > 0 && (
        <section
          aria-labelledby={recentTitleId}
          className="mt-10 w-full"
        >
          <h2 className="flex items-baseline gap-2 border-b border-[var(--color-border)] pb-3 text-[14px] font-semibold text-[var(--color-text-primary)]">
            <span id={recentTitleId} className="shrink-0">{t('empty.recentTitle')}</span>
            {projectLabel ? (
              <span className="min-w-0 truncate font-normal text-[var(--color-text-tertiary)]">{projectLabel}</span>
            ) : null}
          </h2>
          <ul className="-mx-2.5 pt-1.5">
            {recent.map((session) => (
              <li key={session.id}>
                <button
                  type="button"
                  onClick={() => openSession(session)}
                  title={session.title || t('session.untitled')}
                  className="flex h-11 w-full items-center gap-3 rounded-[var(--radius-md)] px-2.5 text-left text-[14px] text-[var(--color-text-primary)] transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
                >
                  <MessageSquare size={16} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{session.title || t('session.untitled')}</span>
                  {!projectPath && getSessionProjectKey(session) !== 'unknown' && (
                    <span className="flex w-1/4 items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                      <Folder size={14} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">{getSessionWorkspaceLabel(session, resolveProjectDisplayName)}</span>
                    </span>
                  )}
                  <span className="min-w-20 shrink-0 text-right text-[12px] tabular-nums text-[var(--color-text-tertiary)]">
                    {formatRelativeTime(session.modifiedAt, t)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/**
 * Sessions that belong to `projectPath` — by project key, or by a work dir
 * inside it — newest first. Empty sessions (no messages) are left out: they
 * are other blank drafts, not threads worth returning to.
 */
export function pickRecentSessions(
  sessions: SessionListItem[],
  projectPath: string | null,
  excludeSessionId: string | null,
  limit = RECENT_LIMIT,
): SessionListItem[] {
  const target = projectPath?.trim() ? projectPath : null
  // Equality through `isSameOrChildPath` both ways, so the macOS `/private`
  // spelling of a temp path still matches the one the shell used.
  const samePlace = (a: string, b: string) => isSameOrChildPath(a, b) && isSameOrChildPath(b, a)
  const inProject = (session: SessionListItem) => {
    if (!target) return true
    if (samePlace(getSessionProjectKey(session), target)) return true
    return session.workDir ? samePlace(session.workDir, target) : false
  }
  return sessions
    .filter((session) => !session.archived && session.id !== excludeSessionId && session.messageCount > 0 && inProject(session))
    .sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : a.modifiedAt > b.modifiedAt ? -1 : 0))
    .slice(0, limit)
}

function formatRelativeTime(dateStr: string, t: Translate): string {
  const date = new Date(dateStr)
  const timestamp = date.getTime()
  if (!Number.isFinite(timestamp)) return ''
  const min = Math.floor((Date.now() - timestamp) / 60000)
  if (min < 1) return t('session.timeJustNow')
  if (min < 60) return t('session.timeMinutes', { n: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return t('session.timeHours', { n: hr })
  const day = Math.floor(hr / 24)
  if (day < 30) return t('session.timeDays', { n: day })
  return new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(date)
}
