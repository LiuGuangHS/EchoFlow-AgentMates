import { Menu } from '@base-ui/react/menu'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Ellipsis, History, Pencil, Plus, Trash2 } from 'lucide-react'
import { ApiError } from '@/api/client'
import type { VoiceCatalog, VoiceVocabularyEntry, VoiceVocabularySuggestion } from '@/api/voice'
import { SettingsGroup, SettingsSection } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { LoadingState } from '@/components/ui/LoadingState'
import { SearchField } from '@/components/ui/SearchField'
import { DATE_LOCALES } from '@/features/tokenUsage/heatmapModel'
import { useTranslation } from '@/i18n'
import type { TranslationKey } from '@/i18n/locales/en'
import { useSettingsStore } from '@/stores/settingsStore'
import { useVoiceVocabularyStore, VoiceVocabularySkippedError } from '@/stores/voiceVocabularyStore'
import { VoiceHistoryVocabularyDialog } from './VoiceHistoryVocabularyDialog'
import { VoiceVocabularyBulkDialog } from './VoiceVocabularyBulkDialog'
import { cleanVocabularyTerm, parseVocabularyAliases } from './voiceVocabularyText'

/** Rows shown before "Show all"; a long vocabulary should not push the rest of the page away. */
export const VOCABULARY_VISIBLE_ROWS = 8
/** Suggestions are a nudge, not a second list to manage. */
const MAX_SUGGESTIONS = 5

const GRID = 'grid grid-cols-[minmax(0,200px)_minmax(0,1fr)_28px] items-center gap-x-4'

type Draft = {
  id: number
  /** The term being edited, or null while adding a new one. */
  from: string | null
  term: string
  aliases: string
  error?: TranslationKey
}

function saveErrorKey(error: unknown): TranslationKey {
  if (error instanceof VoiceVocabularySkippedError) return 'voice.settings.vocabulary.skipped'
  return error instanceof ApiError && error.status === 409
    ? 'voice.settings.vocabulary.exists'
    : 'voice.settings.vocabulary.saveFailed'
}

/**
 * Settings → Voice input → Personal vocabulary: the words AI correction should
 * prefer, each with what it tends to be misheard as. Filled by hand, by
 * pasting a list, from words correction keeps fixing, or from chat history.
 */
export function VoiceVocabularySettings({ catalog }: { catalog: VoiceCatalog }) {
  const connection = useVoiceVocabularyStore(state => state.connectionVersion)
  // A matching word on the next host must not inherit an editor or an open menu.
  return <VocabularySection key={connection} catalog={catalog} />
}

function VocabularySection({ catalog }: { catalog: VoiceCatalog }) {
  const t = useTranslation()
  const locale = useSettingsStore(state => state.locale)
  const vocabulary = useVoiceVocabularyStore(state => state.vocabulary)
  const loadError = useVoiceVocabularyStore(state => state.error)
  const load = useVoiceVocabularyStore(state => state.load)
  const add = useVoiceVocabularyStore(state => state.add)
  const update = useVoiceVocabularyStore(state => state.update)
  const remove = useVoiceVocabularyStore(state => state.remove)
  const dismissSuggestion = useVoiceVocabularyStore(state => state.dismissSuggestion)

  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const nextDraftId = useRef(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  // Reserve a row synchronously across keyboard and button handlers. An edit
  // also records its proposed name until the store publishes the new list.
  const pending = useRef(new Map<string, string | null>())
  const [busy, setBusy] = useState<ReadonlyMap<string, string | null>>(() => new Map())
  const latestAction = useRef<string | null>(null)
  const [actionFailed, setActionFailed] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const addRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const rowTriggers = useRef(new Map<string, HTMLButtonElement>())
  const [focusOrder, setFocusOrder] = useState<string[] | null>(null)

  useLayoutEffect(() => {
    if (!focusOrder) return
    setFocusOrder(null)
    // A deletion can finish after the user has already moved elsewhere.
    if (document.activeElement !== document.body) return
    const row = focusOrder.map(term => rowTriggers.current.get(term)).find(button => button && !button.disabled)
    const target = row ?? searchRef.current ?? addRef.current
    target?.focus()
  }, [focusOrder])

  useEffect(() => {
    // Correction keeps adding suggestions in the background; re-read on entry.
    void load({ force: true })
  }, [load])

  const terms = useMemo(() => vocabulary?.terms ?? [], [vocabulary])
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return terms
    return terms.filter(entry => entry.term.toLowerCase().includes(needle)
      || entry.aliases.some(alias => alias.toLowerCase().includes(needle)))
  }, [query, terms])
  const collapsible = !query.trim() && filtered.length > VOCABULARY_VISIBLE_ROWS
  const visible = collapsible && !expanded ? filtered.slice(0, VOCABULARY_VISIBLE_ROWS) : filtered
  const suggestions = (vocabulary?.suggestions ?? []).slice(0, MAX_SUGGESTIONS)

  const restoreRowFocus = (index: number) => {
    // Another deletion may have shifted the original neighbors by the time we finish.
    const candidates = [filtered[index], filtered[index + 1], filtered[index - 1]]
    setFocusOrder(candidates.flatMap(entry => entry ? [entry.term] : []))
  }

  const startDraft = (entry?: VoiceVocabularyEntry) => {
    setDraft({
      id: ++nextDraftId.current,
      from: entry?.term ?? null,
      term: entry?.term ?? '',
      aliases: entry?.aliases.join(', ') ?? '',
    })
  }

  const begin = (key: string, nextTerm: string | null = null) => {
    if (pending.current.has(key)) return false
    pending.current.set(key, nextTerm)
    setBusy(new Map(pending.current))
    return true
  }

  const finish = (key: string) => {
    pending.current.delete(key)
    setBusy(new Map(pending.current))
  }

  const draftKey = draft && (draft.from === null ? `add:${draft.id}` : `word:${draft.from}`)
  const saveDraft = async () => {
    if (!draft || !draftKey) return
    const term = cleanVocabularyTerm(draft.term)
    if (!term) {
      setDraft({ ...draft, error: 'voice.settings.vocabulary.invalidTerm' })
      return
    }
    if (!begin(draftKey, term)) return
    const aliases = parseVocabularyAliases(draft.aliases, term)
    const submitted = { ...draft, error: undefined }
    setDraft(submitted)
    try {
      if (draft.from === null) await add([{ term, aliases }], { source: 'manual' })
      else await update(draft.from, { term, aliases })
      setDraft(current => {
        if (current === submitted) return null
        // More typing in this editor belongs to the newly confirmed name.
        if (current?.id === submitted.id && submitted.from !== null) return { ...current, from: term }
        return current
      })
    } catch (error) {
      setDraft(current => current === submitted ? { ...current, error: saveErrorKey(error) } : current)
    } finally {
      finish(draftKey)
    }
  }

  const act = async (key: string, action: () => Promise<unknown>, index?: number) => {
    if (!begin(key)) return
    latestAction.current = key
    setActionFailed(false)
    try {
      await action()
    } catch {
      if (latestAction.current === key) setActionFailed(true)
    } finally {
      finish(key)
      if (latestAction.current === key && index !== undefined) restoreRowFocus(index)
    }
  }

  const history = vocabulary?.history ?? null
  const historyDate = history ? new Date(history.lastRunAt) : null
  const correctionOn = catalog.preferences.correctionEnabled

  const title = (
    <>
      {t('voice.settings.vocabulary.title')}
      {vocabulary ? (
        <span className="font-normal text-[var(--color-text-tertiary)]">
          {' · '}{t('voice.settings.vocabulary.count', { count: terms.length })}
        </span>
      ) : null}
      {!correctionOn ? (
        <span className="ml-2 text-xs font-normal text-[var(--color-text-tertiary)]">
          {t('voice.settings.vocabulary.needsCorrection')}
        </span>
      ) : null}
    </>
  )

  const actions = (
    <>
      <Button
        variant="secondary"
        size="sm"
        icon={<History size={13} strokeWidth={1.75} aria-hidden="true" />}
        onClick={() => setHistoryOpen(true)}
        disabled={!vocabulary}
      >
        {t('voice.settings.vocabulary.fromHistory')}
      </Button>
      <Button variant="secondary" size="sm" onClick={() => setBulkOpen(true)} disabled={!vocabulary}>
        {t('voice.settings.vocabulary.bulkPaste')}
      </Button>
      <Button
        ref={addRef}
        variant="primary"
        size="sm"
        icon={<Plus size={13} strokeWidth={1.75} aria-hidden="true" />}
        onClick={() => startDraft()}
        disabled={!vocabulary || draft !== null}
      >
        {t('voice.settings.vocabulary.add')}
      </Button>
    </>
  )

  const draftRow = (index: number | null = null) => draft && draftKey ? (
    <VocabularyDraftRow
      key={`draft:${draft.id}`}
      draft={draft}
      saving={busy.has(draftKey)}
      errorKey={draft.error ?? null}
      onChange={next => setDraft({ ...next, error: undefined })}
      onSave={() => { void saveDraft() }}
      onCancel={() => {
        if (index !== null) restoreRowFocus(index)
        setDraft(null)
      }}
    />
  ) : null

  // The store can render a rename before the awaiting save resumes. Keep
  // the same keyed input mounted through that handoff and through filtering.
  const editingTerm = draft?.from && draftKey && !terms.some(entry => entry.term === draft.from)
    ? busy.get(draftKey) ?? draft.from
    : draft?.from
  const rows = visible.map((entry, index) => editingTerm === entry.term ? draftRow(index) : (
    <VocabularyRow
      key={`word:${entry.term}`}
      entry={entry}
      triggerRef={button => {
        if (button) rowTriggers.current.set(entry.term, button)
        else rowTriggers.current.delete(entry.term)
      }}
      busy={busy.has(`word:${entry.term}`)}
      onEdit={() => startDraft(entry)}
      onRemove={() => { void act(`word:${entry.term}`, () => remove(entry.term), index) }}
    />
  ))
  if (draft && !visible.some(entry => entry.term === editingTerm)) rows.unshift(draftRow())

  return (
    <SettingsSection title={title} description={t('voice.settings.vocabulary.description')} action={actions}>
      {!vocabulary ? (
        loadError ? (
          <ErrorState
            size="md"
            title={t('voice.settings.vocabulary.loadFailed')}
            detail={loadError}
            retryLabel={t('common.retry')}
            onRetry={() => { void load({ force: true }) }}
          />
        ) : (
          <LoadingState size="sm" label={t('common.loading')} />
        )
      ) : terms.length === 0 && draft === null ? (
        <EmptyState
          variant="dashed"
          size="sm"
          // Under the section's own h3.
          headingLevel={4}
          title={t('voice.settings.vocabulary.emptyTitle')}
          description={t('voice.settings.vocabulary.emptyDescription')}
        />
      ) : (
        <SettingsGroup data-testid="voice-vocabulary-list">
          {terms.length > 0 ? (
            <div className="px-4 py-2.5">
              <SearchField
                ref={searchRef}
                size="sm"
                value={query}
                onChange={setQuery}
                label={t('voice.settings.vocabulary.search')}
                placeholder={t('voice.settings.vocabulary.search')}
                clearLabel={t('voice.settings.vocabulary.clearSearch')}
              />
            </div>
          ) : null}
          <div className="px-4">
            <div aria-hidden="true" className={`${GRID} py-2 text-[11px] text-[var(--color-text-tertiary)]`}>
              <span>{t('voice.settings.vocabulary.column.term')}</span>
              <span>{t('voice.settings.vocabulary.column.aliases')}</span>
              <span />
            </div>
            <ul aria-label={t('voice.settings.vocabulary.title')}>{rows}</ul>
            {query.trim() && filtered.length === 0 ? (
              <p className="border-t border-[var(--color-border)] py-3 text-xs text-[var(--color-text-tertiary)]">
                {t('voice.settings.vocabulary.noMatches')}
              </p>
            ) : null}
          </div>
          {collapsible ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs text-[var(--color-text-tertiary)]">
              <span>{t('voice.settings.vocabulary.showing', { shown: visible.length, total: filtered.length })}</span>
              <Button variant="link" size="sm" onClick={() => setExpanded(open => !open)}>
                {expanded ? t('voice.settings.vocabulary.collapse') : t('voice.settings.vocabulary.showAll')}
              </Button>
            </div>
          ) : null}
        </SettingsGroup>
      )}

      {actionFailed ? (
        <p role="alert" className="mt-2 px-0.5 text-xs text-[var(--color-error)]">{t('voice.settings.vocabulary.saveFailed')}</p>
      ) : null}

      {suggestions.length > 0 ? (
        <SettingsGroup className="mt-2" aria-label={t('voice.settings.vocabulary.suggestions.title')}>
          <p className="px-4 pb-1 pt-3 text-xs font-medium text-[var(--color-text-secondary)]">
            {t('voice.settings.vocabulary.suggestions.title')}
          </p>
          <ul className="divide-y divide-[var(--color-border)]">
            {suggestions.map(suggestion => (
              <SuggestionRow
                key={suggestion.term}
                suggestion={suggestion}
                busy={busy.has(`suggest:${suggestion.term}`)}
                onAdd={() => {
                  void act(`suggest:${suggestion.term}`, () => add(
                    [{ term: suggestion.term, aliases: suggestion.heardAs }],
                    { source: 'correction' },
                  ))
                }}
                onDismiss={() => { void act(`suggest:${suggestion.term}`, () => dismissSuggestion(suggestion.term)) }}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}

      {history ? (
        <p data-testid="voice-vocabulary-history" className="mt-2 flex flex-wrap items-center gap-x-2 px-0.5 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
          <span>
            {(() => {
              const dated = historyDate && !Number.isNaN(historyDate.getTime())
              const date = dated ? historyDate.toLocaleDateString(DATE_LOCALES[locale], { month: 'long', day: 'numeric' }) : ''
              // An analysis the user closed without adding anything is not "added 0 words".
              if (history.addedCount === 0) {
                return dated
                  ? t('voice.settings.vocabulary.historyFooterNone', { date })
                  : t('voice.settings.vocabulary.historyFooterNoneUndated')
              }
              return dated
                ? t('voice.settings.vocabulary.historyFooter', { date, count: history.addedCount })
                : t('voice.settings.vocabulary.historyFooterUndated', { count: history.addedCount })
            })()}
          </span>
          <Button variant="link" size="sm" onClick={() => setHistoryOpen(true)}>
            {t('voice.settings.vocabulary.historyAgain')}
          </Button>
        </p>
      ) : null}

      {vocabulary ? (
        <VoiceVocabularyBulkDialog open={bulkOpen} onClose={() => setBulkOpen(false)} vocabulary={vocabulary} />
      ) : null}
      <VoiceHistoryVocabularyDialog
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        initialModel={{ providerId: catalog.preferences.correctionProviderId, modelId: catalog.preferences.correctionModelId }}
        defaultTarget={(catalog.correction as VoiceCatalog['correction'] | undefined)?.defaultTarget ?? null}
      />
    </SettingsSection>
  )
}

function VocabularyRow({ entry, triggerRef, busy, onEdit, onRemove }: {
  entry: VoiceVocabularyEntry
  triggerRef: (button: HTMLButtonElement | null) => void
  busy: boolean
  onEdit: () => void
  onRemove: () => void
}) {
  const t = useTranslation()
  const label = t('voice.settings.vocabulary.rowActions', { term: entry.term })
  const editRef = useRef<HTMLElement>(null)
  const returnToTrigger = useRef(false)
  const item = 'flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-1.5 text-left text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] forced-colors:data-[highlighted]:underline'

  return (
    <li data-testid="voice-vocabulary-row" className={`${GRID} border-t border-[var(--color-border)] py-2.5`}>
      <span className="min-w-0 break-words font-mono text-[13px] text-[var(--color-text-primary)]">{entry.term}</span>
      <span className="min-w-0 break-words text-xs text-[var(--color-text-secondary)]">
        {entry.aliases.length > 0 ? entry.aliases.join('、') : <span className="text-[var(--color-text-tertiary)]">—</span>}
      </span>
      <Menu.Root
        modal={false}
        onOpenChange={(open, { reason }) => {
          returnToTrigger.current = !open && (reason === 'escape-key' || reason === 'trigger-press')
        }}
      >
        <Menu.Trigger disabled={busy} render={
          <IconButton
            ref={triggerRef}
            icon={<Ellipsis size={15} strokeWidth={1.75} aria-hidden="true" />}
            label={label}
            size="xs"
            tone="muted"
            loading={busy}
            className="justify-self-end"
          />
        } />
        <Menu.Portal>
          <Menu.Positioner positionMethod="fixed" align="end" sideOffset={4} className="z-[var(--z-dropdown)]">
            <Menu.Popup
              aria-label={label}
              finalFocus={() => returnToTrigger.current}
              className="glass-panel max-h-[var(--available-height)] w-32 overflow-y-auto rounded-[var(--radius-lg)] p-1"
              onFocus={event => {
                if (event.target === event.currentTarget) editRef.current?.focus({ preventScroll: true })
              }}
            >
              <Menu.Item
                ref={editRef}
                className={`${item} text-[var(--color-text-primary)] data-[highlighted]:bg-[var(--color-surface-hover)]`}
                onClick={onEdit}
              >
                <Pencil size={14} strokeWidth={1.75} aria-hidden="true" className="text-[var(--color-text-tertiary)]" />
                {t('voice.settings.vocabulary.edit')}
              </Menu.Item>
              <Menu.Item
                className={`${item} text-[var(--color-error)] data-[highlighted]:bg-[var(--color-error-soft)]`}
                onClick={onRemove}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                {t('common.delete')}
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </li>
  )
}

function VocabularyDraftRow({ draft, saving, errorKey, onChange, onSave, onCancel }: {
  draft: Draft
  saving: boolean
  errorKey: TranslationKey | null
  onChange: (draft: Draft) => void
  onSave: () => void
  onCancel: () => void
}) {
  const t = useTranslation()
  const termId = useId()
  const aliasesId = useId()
  const errorId = useId()

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      onSave()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
  }

  return (
    <li data-testid="voice-vocabulary-draft" className="space-y-2 border-t border-[var(--color-border)] py-3">
      <div className="grid grid-cols-[minmax(0,200px)_minmax(0,1fr)] gap-x-4 gap-y-1">
        <label htmlFor={termId} className="text-[11px] text-[var(--color-text-tertiary)]">
          {t('voice.settings.vocabulary.column.term')}
        </label>
        <label htmlFor={aliasesId} className="text-[11px] text-[var(--color-text-tertiary)]">
          {t('voice.settings.vocabulary.aliasesLabel')}
        </label>
        <Input
          id={termId}
          size="md"
          autoFocus
          value={draft.term}
          maxLength={64}
          className="font-mono"
          aria-describedby={errorKey ? errorId : undefined}
          aria-invalid={errorKey ? true : undefined}
          onChange={(event) => onChange({ ...draft, term: event.target.value })}
          onKeyDown={onKeyDown}
        />
        <Input
          id={aliasesId}
          size="md"
          value={draft.aliases}
          placeholder={t('voice.settings.vocabulary.aliasesPlaceholder')}
          onChange={(event) => onChange({ ...draft, aliases: event.target.value })}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {errorKey ? (
          <p id={errorId} role="alert" className="mr-auto text-xs text-[var(--color-error)]">{t(errorKey)}</p>
        ) : null}
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={saving}>{t('common.cancel')}</Button>
        <Button variant="primary" size="sm" loading={saving} disabled={!draft.term.trim()} onClick={onSave}>
          {t('voice.settings.vocabulary.save')}
        </Button>
      </div>
    </li>
  )
}

function SuggestionRow({ suggestion, busy, onAdd, onDismiss }: {
  suggestion: VoiceVocabularySuggestion
  busy: boolean
  onAdd: () => void
  onDismiss: () => void
}) {
  const t = useTranslation()
  return (
    <li data-testid="voice-vocabulary-suggestion" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
      <span className="font-mono text-[13px] text-[var(--color-text-primary)]">{suggestion.term}</span>
      <span className="min-w-0 flex-1 text-xs text-[var(--color-text-tertiary)]">
        {suggestion.heardAs.length > 0
          ? t('voice.settings.vocabulary.suggestions.heardAs', {
            heard: suggestion.heardAs.join('、'),
            count: suggestion.count,
          })
          : t('voice.settings.vocabulary.suggestions.count', { count: suggestion.count })}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button variant="secondary" size="sm" loading={busy} onClick={onAdd}>
          {t('voice.settings.vocabulary.suggestions.add')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-label={t('voice.settings.vocabulary.suggestions.dismissNamed', { term: suggestion.term })}
          onClick={onDismiss}
        >
          {t('voice.settings.vocabulary.suggestions.dismiss')}
        </Button>
      </div>
    </li>
  )
}
