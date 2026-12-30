import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import type { VoiceCatalog, VoiceVocabulary, VoiceVocabularyAddResult, VoiceVocabularyEntry } from '@/api/voice'

vi.mock('@/api/voice', () => ({
  voiceApi: {
    vocabulary: vi.fn(),
    addVocabulary: vi.fn(),
    updateVocabulary: vi.fn(),
    removeVocabulary: vi.fn(),
    dismissSuggestion: vi.fn(),
    historySources: vi.fn(),
    suggestFromHistory: vi.fn(),
  },
}))

import { voiceApi } from '@/api/voice'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useVoiceVocabularyStore } from '@/stores/voiceVocabularyStore'
import { VoiceVocabularyBulkDialog } from './VoiceVocabularyBulkDialog'
import { VOCABULARY_VISIBLE_ROWS, VoiceVocabularySettings } from './VoiceVocabularySettings'

const api = vi.mocked(voiceApi)

function entry(term: string, aliases: string[] = []): VoiceVocabularyEntry {
  return { term, aliases, source: 'manual', addedAt: '2026-11-01T00:00:00.000Z' }
}

function vocabulary(patch: Partial<VoiceVocabulary> = {}): VoiceVocabulary {
  return { terms: [], suggestions: [], history: null, maxTerms: 500, ...patch }
}

function catalog(correctionEnabled = true): VoiceCatalog {
  return {
    supported: true,
    providers: [],
    preferences: {
      enabled: true,
      providerId: 'sensevoice-local',
      language: 'auto',
      downloadSource: 'auto',
      correctionEnabled,
      correctionProviderId: null,
      correctionModelId: null,
    },
    limits: { maxAudioSeconds: 60, maxAudioBytes: 1 },
    correction: { defaultTarget: { providerId: 'd', providerName: 'DeepSeek', modelId: 'deepseek-flash' }, target: null },
  }
}

async function renderSection(current: VoiceVocabulary, correctionEnabled = true) {
  api.vocabulary.mockResolvedValue(current)
  render(<VoiceVocabularySettings catalog={catalog(correctionEnabled)} />)
  await waitFor(() => expect(useVoiceVocabularyStore.getState().vocabulary).not.toBeNull())
}

const rows = () => screen.queryAllByTestId('voice-vocabulary-row')
const title = () => screen.getByRole('heading', { level: 3 })
const rowActions = (term: string) => screen.getByRole('button', { name: `Actions for ${term}` })

beforeEach(() => {
  vi.clearAllMocks()
  api.vocabulary.mockReset()
  api.removeVocabulary.mockReset()
  // Base UI dispatches a PointerEvent for keyboard activation, which jsdom lacks.
  if (!window.PointerEvent) vi.stubGlobal('PointerEvent', MouseEvent)
  useSettingsStore.setState({ locale: 'en' })
  useVoiceVocabularyStore.setState({ vocabulary: null, loading: false, error: null })
  useProviderStore.setState({ providers: [], hasLoadedProviders: true, isLoading: false })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
})

describe('VoiceVocabularySettings', () => {
  it('starts empty with an explanation, the count, and a note while correction is off', async () => {
    await renderSection(vocabulary(), false)

    expect(title()).toHaveTextContent('Personal vocabulary · 0')
    expect(title()).toHaveTextContent('Takes effect once AI correction is on')
    expect(screen.getByText('No words yet')).toBeInTheDocument()
    expect(screen.getByText(/such as a project name like EchoFlow AgentMates/)).toBeInTheDocument()
    // The actions stay available before correction is on.
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Paste list' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Build from chat history' })).toBeEnabled()
  })

  it('does not show the note once correction is on', async () => {
    await renderSection(vocabulary({ terms: [entry('cc-haha')] }))
    expect(title()).not.toHaveTextContent('Takes effect once AI correction is on')
  })

  it('lists words with what they are heard as, the first rows first, and expands', async () => {
    const terms = Array.from({ length: VOCABULARY_VISIBLE_ROWS + 2 }, (_, index) => entry(`term-${index}`))
    terms[0] = entry('cc-haha', ['CC杠哈哈', '西西哈哈'])
    await renderSection(vocabulary({ terms }))

    expect(title()).toHaveTextContent(`Personal vocabulary · ${terms.length}`)
    expect(rows()).toHaveLength(VOCABULARY_VISIBLE_ROWS)
    expect(rows()[0]).toHaveTextContent('cc-haha')
    expect(rows()[0]).toHaveTextContent('CC杠哈哈、西西哈哈')
    expect(rows()[1]).toHaveTextContent('—')
    expect(screen.getByText(`Showing ${VOCABULARY_VISIBLE_ROWS} of ${terms.length}`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(rows()).toHaveLength(terms.length)
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(rows()).toHaveLength(VOCABULARY_VISIBLE_ROWS)
  })

  it('searches terms and what they are heard as', async () => {
    await renderSection(vocabulary({ terms: [entry('cc-haha', ['西西哈哈']), entry('Agent Browser', ['agent brother']), entry('JSVMP')] }))

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search vocabulary' }), { target: { value: 'BROTHER' } })
    expect(rows().map(row => row.textContent)).toEqual([expect.stringContaining('Agent Browser')])

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search vocabulary' }), { target: { value: 'nothing-like-this' } })
    expect(rows()).toHaveLength(0)
    expect(screen.getByText('No matching words.')).toBeInTheDocument()
  })

  it('adds a word inline with comma-separated readings, saving on Enter', async () => {
    await renderSection(vocabulary())
    const saved = vocabulary({ terms: [entry('OpenRouter', ['open router', '欧喷路由'])] })
    api.addVocabulary.mockResolvedValue({ vocabulary: saved, added: 1, merged: 0, skipped: 0 })

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.change(screen.getByLabelText('Word'), { target: { value: '  OpenRouter ' } })
    fireEvent.change(screen.getByLabelText('Often heard as (optional, separate with commas)'), { target: { value: 'open router、欧喷路由, open router' } })
    fireEvent.keyDown(screen.getByLabelText('Word'), { key: 'Enter' })

    await waitFor(() => expect(api.addVocabulary).toHaveBeenCalledWith(
      [{ term: 'OpenRouter', aliases: ['open router', '欧喷路由'] }],
      { source: 'manual' },
    ))
    await waitFor(() => expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull())
    expect(rows()[0]).toHaveTextContent('OpenRouter')
  })

  it('cancels the inline row with Esc or Cancel without saving', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP')] }))

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.keyDown(screen.getByLabelText('Word'), { key: 'Escape' })
    expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(within(screen.getByTestId('voice-vocabulary-draft')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
    expect(api.addVocabulary).not.toHaveBeenCalled()
  })

  it('navigates the row menu by keyboard and returns to its trigger on Escape', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP'), entry('Codex')] }))
    const trigger = rowActions('Codex')
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const menu = screen.getByRole('menu', { name: 'Actions for Codex' })
    expect(menu).toHaveClass('glass-panel')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const edit = within(menu).getByRole('menuitem', { name: 'Edit' })
    const remove = within(menu).getByRole('menuitem', { name: 'Delete' })
    await waitFor(() => expect(edit).toHaveFocus())
    fireEvent.keyDown(edit, { key: 'ArrowDown' })
    await waitFor(() => expect(remove).toHaveFocus())
    fireEvent.keyDown(remove, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
    expect(api.removeVocabulary).not.toHaveBeenCalled()
  })

  it('dismisses the menu on an outside press and leaves focus in search', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP')] }))
    fireEvent.click(rowActions('JSVMP'))
    const edit = screen.getByRole('menuitem', { name: 'Edit' })
    await waitFor(() => expect(edit).toHaveFocus())
    const search = screen.getByRole('searchbox')
    fireEvent.pointerDown(search)
    act(() => search.focus())
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(search).toHaveFocus()
  })

  it.each(['Cancel', 'Escape'])('returns to the original word after editing and pressing %s', async cancel => {
    await renderSection(vocabulary({ terms: [entry('JSVMP'), entry('Codex')] }))
    fireEvent.keyDown(rowActions('Codex'), { key: 'ArrowDown' })
    const edit = screen.getByRole('menuitem', { name: 'Edit' })
    await waitFor(() => expect(edit).toHaveFocus())
    fireEvent.keyDown(edit, { key: 'Enter' })
    const word = screen.getByLabelText('Word')
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(word).toHaveFocus())
    fireEvent.change(word, { target: { value: 'Changed' } })
    if (cancel === 'Escape') fireEvent.keyDown(word, { key: 'Escape' })
    else fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(rowActions('Codex')).toHaveFocus())
    expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
    expect(api.updateVocabulary).not.toHaveBeenCalled()
  })

  it('edits a word from its row menu and explains a clash with another word', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP', ['GSVMP']), entry('Codex')] }))

    fireEvent.click(rowActions('JSVMP'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(screen.getByLabelText('Word')).toHaveValue('JSVMP')
    expect(screen.getByLabelText('Often heard as (optional, separate with commas)')).toHaveValue('GSVMP')

    api.updateVocabulary.mockRejectedValueOnce(new ApiError(409, { error: 'conflict' }))
    fireEvent.change(screen.getByLabelText('Word'), { target: { value: 'Codex' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save ↵' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This word is already in the vocabulary.')

    api.updateVocabulary.mockResolvedValueOnce({ vocabulary: vocabulary({ terms: [entry('JSVMP', ['GSVMP', 'J S V M P']), entry('Codex')] }) })
    fireEvent.change(screen.getByLabelText('Word'), { target: { value: 'JSVMP' } })
    fireEvent.change(screen.getByLabelText('Often heard as (optional, separate with commas)'), { target: { value: 'GSVMP, J S V M P' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save ↵' }))

    await waitFor(() => expect(api.updateVocabulary).toHaveBeenLastCalledWith('JSVMP', { term: 'JSVMP', aliases: ['GSVMP', 'J S V M P'] }))
    await waitFor(() => expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull())
  })

  it.each([
    { terms: ['A', 'B', 'C'], query: '', target: 'Actions for C' },
    { terms: ['A', 'B'], query: '', target: 'Actions for A' },
    { terms: ['A', 'B'], query: 'B', target: 'Search vocabulary' },
    { terms: ['B'], query: '', target: 'Add' },
  ])('deletes once and focuses $target', async ({ terms, query, target }) => {
    const entries = terms.map(term => entry(term))
    await renderSection(vocabulary({ terms: entries }))
    if (query) fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } })
    api.removeVocabulary.mockResolvedValueOnce({ vocabulary: vocabulary({ terms: entries.filter(item => item.term !== 'B') }) })

    fireEvent.keyDown(rowActions('B'), { key: 'ArrowUp' })
    const remove = screen.getByRole('menuitem', { name: 'Delete' })
    await waitFor(() => expect(remove).toHaveFocus())
    fireEvent.keyDown(remove, { key: 'Enter' })

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Actions for B' })).toBeNull())
    expect(api.removeVocabulary).toHaveBeenCalledExactlyOnceWith('B')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole(query ? 'searchbox' : 'button', { name: target })).toHaveFocus()
  })

  it('keeps the original trigger available for retry after a failed delete', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP')] }))
    api.removeVocabulary.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(rowActions('JSVMP'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the vocabulary')
    expect(rowActions('JSVMP')).toBeEnabled()
    expect(rowActions('JSVMP')).toHaveFocus()
  })

  it.each(['search', 'cancel an edit'])('preserves focus when users %s during a pending delete', async action => {
    await renderSection(vocabulary({ terms: [entry('JSVMP'), entry('Codex')] }))
    let finish!: (result: { vocabulary: VoiceVocabulary }) => void
    api.removeVocabulary.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const trigger = rowActions('JSVMP')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(trigger).toBeDisabled()
    if (action === 'search') {
      act(() => screen.getByRole('searchbox').focus())
    } else {
      fireEvent.click(rowActions('Codex'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
      fireEvent.keyDown(screen.getByLabelText('Word'), { key: 'Escape' })
    }
    const target = action === 'search' ? screen.getByRole('searchbox') : rowActions('Codex')
    expect(target).toHaveFocus()
    await act(async () => finish({ vocabulary: vocabulary({ terms: [entry('Codex')] }) }))
    expect(rows()).toHaveLength(1)
    expect(target).toHaveFocus()
  })

  it('suggests words AI correction keeps fixing, adding them with what they were heard as', async () => {
    const suggestions = [
      { term: 'Codex', heardAs: ['coded', 'CodeX'], count: 5, lastSeenAt: '2026-11-01T00:00:00.000Z' },
      { term: 'Vercel', heardAs: ['versal'], count: 2, lastSeenAt: '2026-11-01T00:00:00.000Z' },
    ]
    await renderSection(vocabulary({ suggestions }))
    const items = screen.getAllByTestId('voice-vocabulary-suggestion')
    expect(screen.getByText('Recently fixed by AI')).toBeInTheDocument()
    expect(items[0]).toHaveTextContent('Heard as coded、CodeX · 5×')

    api.addVocabulary.mockResolvedValue({ vocabulary: vocabulary({ terms: [entry('Codex', ['coded', 'CodeX'])], suggestions: [suggestions[1]!] }), added: 1, merged: 0, skipped: 0 })
    fireEvent.click(within(items[0]!).getByRole('button', { name: 'Add to vocabulary' }))
    await waitFor(() => expect(api.addVocabulary).toHaveBeenCalledWith([{ term: 'Codex', aliases: ['coded', 'CodeX'] }], { source: 'correction' }))
    await waitFor(() => expect(screen.getAllByTestId('voice-vocabulary-suggestion')).toHaveLength(1))

    api.dismissSuggestion.mockResolvedValue({ vocabulary: vocabulary({ terms: [entry('Codex')] }) })
    fireEvent.click(screen.getByRole('button', { name: 'Ignore Vercel' }))
    await waitFor(() => expect(api.dismissSuggestion).toHaveBeenCalledWith('Vercel'))
    await waitFor(() => expect(screen.queryByTestId('voice-vocabulary-suggestion')).toBeNull())
  })

  it('says when words were last added from history and offers to analyze again', async () => {
    api.historySources.mockResolvedValue({ sources: [], days: 14 })
    await renderSection(vocabulary({ terms: [entry('cc-haha')], history: { lastRunAt: '2026-11-01T08:00:00.000Z', addedCount: 91 } }))

    expect(screen.getByTestId('voice-vocabulary-history')).toHaveTextContent(/Added 91 words from chat history on November 1\./)
    fireEvent.click(screen.getByRole('button', { name: 'Analyze again' }))
    expect(await screen.findByRole('dialog', { name: 'Build vocabulary from chat history' })).toBeInTheDocument()
  })

  it('does not claim "added 0 words" after an analysis the user closed without adding anything', async () => {
    api.historySources.mockResolvedValue({ sources: [], days: 14 })
    await renderSection(vocabulary({ terms: [entry('cc-haha')], history: { lastRunAt: '2026-11-01T08:00:00.000Z', addedCount: 0 } }))

    const footer = screen.getByTestId('voice-vocabulary-history')
    expect(footer).toHaveTextContent(/Chat history last analyzed on November 1; no words were added\./)
    expect(footer).not.toHaveTextContent(/Added 0 words/)
  })

  it('shows a retryable error when the vocabulary cannot be read', async () => {
    api.vocabulary.mockRejectedValueOnce(new Error('offline'))
    render(<VoiceVocabularySettings catalog={catalog()} />)

    expect(await screen.findByText('Could not load the personal vocabulary.')).toBeInTheDocument()
    api.vocabulary.mockResolvedValue(vocabulary())
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No words yet')).toBeInTheDocument()
  })
})

describe('VoiceVocabularySettings pending requests', () => {
  afterEach(() => {
    api.addVocabulary.mockReset()
    api.updateVocabulary.mockReset()
  })

  function pendingReply<T = { vocabulary: VoiceVocabulary }>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((accept, decline) => {
      resolve = accept
      reject = decline
    })
    return { promise, resolve, reject }
  }

  function choose(term: string, action: 'Edit' | 'Delete') {
    fireEvent.click(rowActions(term))
    fireEvent.click(screen.getByRole('menuitem', { name: action }))
  }

  const word = () => screen.getByLabelText('Word')
  const aliases = () => screen.getByLabelText('Often heard as (optional, separate with commas)')
  const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  const submit = () => fireEvent.keyDown(word(), { key: 'Enter' })

  it('resets search, the pending editor and row ownership on a new connection with the same word', async () => {
    await renderSection(vocabulary({ terms: [entry('Atlas', ['old host'])] }))
    const pending = pendingReply()
    api.updateVocabulary.mockReturnValueOnce(pending.promise)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Atlas' } })
    choose('Atlas', 'Edit')
    fireEvent.change(aliases(), { target: { value: 'old draft' } })
    submit()
    await waitFor(() => expect(api.updateVocabulary).toHaveBeenCalledTimes(1))

    api.vocabulary.mockResolvedValueOnce(vocabulary({ terms: [entry('Atlas', ['new host'])] }))
    await act(async () => endConnection())
    expect.soft(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
    expect.soft(screen.getByRole('searchbox')).toHaveValue('')
    expect.soft(api.vocabulary).toHaveBeenCalledTimes(2)
    await act(async () => pending.reject(new ApiError(409, { error: 'conflict' })))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(rowActions('Atlas')).toBeEnabled()
    choose('Atlas', 'Edit')
    expect(aliases()).toHaveValue('new host')
  })

  it('closes a row menu on a new connection before the same word can be deleted', async () => {
    await renderSection(vocabulary({ terms: [entry('Atlas', ['old host'])] }))
    fireEvent.click(rowActions('Atlas'))
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
    api.vocabulary.mockResolvedValueOnce(vocabulary({ terms: [entry('Atlas', ['new host'])] }))
    await act(async () => endConnection())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(rows()[0]).toHaveTextContent('new host')
    expect(api.removeVocabulary).not.toHaveBeenCalled()
  })

  it.each([
    { savedTerm: 'OpenRouter', nextTerm: 'OpenRouter' },
    { savedTerm: 'RouterKit', nextTerm: 'RouterPro' },
  ])('keeps editing after saving as $savedTerm and uses that name on the next save', async ({ savedTerm, nextTerm }) => {
    await renderSection(vocabulary({ terms: [entry('OpenRouter'), entry('Codex')] }))
    const pending = pendingReply()
    api.updateVocabulary.mockReturnValueOnce(pending.promise)
    choose('OpenRouter', 'Edit')
    fireEvent.change(word(), { target: { value: savedTerm } })
    fireEvent.change(aliases(), { target: { value: 'open router' } })
    submit()
    await waitFor(() => expect(api.updateVocabulary).toHaveBeenCalledWith('OpenRouter', {
      term: savedTerm, aliases: ['open router'],
    }))

    fireEvent.change(word(), { target: { value: nextTerm } })
    act(() => aliases().focus())
    fireEvent.change(aliases(), { target: { value: 'router pro, 路由' } })
    const saved = vocabulary({ terms: [entry(savedTerm, ['open router']), entry('Codex')] })
    await act(async () => pending.resolve({ vocabulary: saved }))
    expect(word()).toHaveValue(nextTerm)
    expect(aliases()).toHaveValue('router pro, 路由')
    expect(aliases()).toHaveFocus()

    const updated = vocabulary({ terms: [entry(nextTerm, ['router pro', '路由']), entry('Codex')] })
    api.updateVocabulary.mockResolvedValueOnce({ vocabulary: updated })
    fireEvent.keyDown(aliases(), { key: 'Enter' })
    await waitFor(() => expect(rowActions(nextTerm)).toBeEnabled())
    expect(api.updateVocabulary).toHaveBeenLastCalledWith(savedTerm, { term: nextTerm, aliases: ['router pro', '路由'] })
    expect(api.updateVocabulary).toHaveBeenCalledTimes(2)
  })

  it.each(['success', 'conflict'])('leaves the adjacent word alone after a late %s', async outcome => {
    await renderSection(vocabulary({ terms: [entry('OpenRouter'), entry('Codex')] }))
    const pending = pendingReply()
    api.updateVocabulary.mockReturnValueOnce(pending.promise)
    choose('OpenRouter', 'Edit')
    const term = outcome === 'success' ? 'RouterKit' : 'Codex'
    fireEvent.change(word(), { target: { value: term } })
    fireEvent.click(screen.getByRole('button', { name: 'Save ↵' }))
    await waitFor(() => expect(api.updateVocabulary).toHaveBeenCalledWith('OpenRouter', { term, aliases: [] }))

    choose('Codex', 'Edit')
    act(() => aliases().focus())
    fireEvent.change(aliases(), { target: { value: 'code x' } })
    await act(async () => {
      if (outcome === 'success') pending.resolve({ vocabulary: vocabulary({ terms: [entry('RouterKit'), entry('Codex')] }) })
      else pending.reject(new ApiError(409, { error: 'conflict' }))
    })
    expect(word()).toHaveValue('Codex')
    expect(aliases()).toHaveValue('code x')
    expect(aliases()).toHaveFocus()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save ↵' })).toBeEnabled()
  })

  it('drops a conflict for a name the user has already corrected', async () => {
    await renderSection(vocabulary({ terms: [entry('OpenRouter'), entry('Codex')] }))
    const pending = pendingReply()
    api.updateVocabulary.mockReturnValueOnce(pending.promise)
    choose('OpenRouter', 'Edit')
    fireEvent.change(word(), { target: { value: 'Codex' } })
    submit()
    await waitFor(() => expect(api.updateVocabulary).toHaveBeenCalledWith('OpenRouter', { term: 'Codex', aliases: [] }))
    fireEvent.change(word(), { target: { value: 'RouterKit' } })
    await act(async () => pending.reject(new ApiError(409, { error: 'conflict' })))
    expect(word()).toHaveValue('RouterKit')
    expect(word()).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    { action: 'continue typing', reopen: false, next: 'Codex CLI' },
    { action: 'cancel and re-enter the same text', reopen: true, next: 'Codex' },
  ])('keeps the new draft after add when users $action', async ({ reopen, next }) => {
    await renderSection(vocabulary())
    const pending = pendingReply<VoiceVocabularyAddResult>()
    api.addVocabulary.mockReturnValueOnce(pending.promise)
    add()
    fireEvent.change(word(), { target: { value: 'Codex' } })
    submit()
    await waitFor(() => expect(api.addVocabulary).toHaveBeenCalledWith([{ term: 'Codex', aliases: [] }], { source: 'manual' }))

    if (reopen) {
      fireEvent.keyDown(word(), { key: 'Escape' })
      expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
      add()
    }
    fireEvent.change(word(), { target: { value: next } })
    const saved = vocabulary({ terms: [entry('Codex')] })
    await act(async () => pending.resolve({ vocabulary: saved, added: 1, merged: 0, skipped: 0 }))
    expect(word()).toHaveValue(next)
    expect(word()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Save ↵' })).toBeEnabled()
  })

  it('submits only once when Enter repeats across both fields', async () => {
    await renderSection(vocabulary())
    const pending = pendingReply<VoiceVocabularyAddResult>()
    api.addVocabulary.mockReturnValue(pending.promise)
    add()
    fireEvent.change(word(), { target: { value: 'Codex' } })
    submit()
    fireEvent.keyDown(word(), { key: 'Enter', repeat: true })
    fireEvent.keyDown(aliases(), { key: 'Enter' })
    const saved = vocabulary({ terms: [entry('Codex')] })
    await act(async () => pending.resolve({ vocabulary: saved, added: 1, merged: 0, skipped: 0 }))
    expect(api.addVocabulary).toHaveBeenCalledExactlyOnceWith([{ term: 'Codex', aliases: [] }], { source: 'manual' })
    expect(screen.queryByTestId('voice-vocabulary-draft')).toBeNull()
  })

  it('keeps each deleting row disabled and returns to the surviving neighbor', async () => {
    await renderSection(vocabulary({ terms: [entry('A'), entry('B'), entry('C'), entry('D')] }))
    const first = pendingReply()
    const second = pendingReply()
    api.removeVocabulary.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    choose('A', 'Delete')
    choose('B', 'Delete')
    expect.soft(rowActions('A')).toBeDisabled()
    expect(rowActions('B')).toBeDisabled()
    expect(rowActions('C')).toBeEnabled()
    await act(async () => first.resolve({ vocabulary: vocabulary({ terms: [entry('B'), entry('C'), entry('D')] }) }))
    expect.soft(rowActions('B')).toBeDisabled()
    await act(async () => second.resolve({ vocabulary: vocabulary({ terms: [entry('C'), entry('D')] }) }))
    expect(api.removeVocabulary.mock.calls).toEqual([['A'], ['B']])
    expect(rows()).toHaveLength(2)
    expect(rowActions('C')).toHaveFocus()
  })
})

describe('VoiceVocabularyBulkDialog', () => {
  it('locks the submitted paste until the reply and allows edits after failure', async () => {
    const onClose = vi.fn()
    const pending = Promise.withResolvers<never>()
    api.addVocabulary.mockReturnValueOnce(pending.promise)
    render(<VoiceVocabularyBulkDialog open onClose={onClose} vocabulary={vocabulary()} />)
    const box = screen.getByRole('textbox', { name: 'Vocabulary list' })
    fireEvent.change(box, { target: { value: 'Nova = nova one' } })
    const submit = screen.getByRole('button', { name: 'Add 1' })
    fireEvent.click(submit)

    expect(box).toBeVisible()
    expect.soft(box).toBeDisabled()
    expect(box).toHaveValue('Nova = nova one')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(submit).toBeDisabled()
    expect(submit).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(submit)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(api.addVocabulary).toHaveBeenCalledExactlyOnceWith([{ term: 'Nova', aliases: ['nova one'] }], { source: 'manual' })

    await act(async () => pending.reject(new Error('offline')))
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the vocabulary')
    expect(box).toBeEnabled()
    expect(box).toHaveValue('Nova = nova one')
    expect(submit).toBeEnabled()
    fireEvent.change(box, { target: { value: 'Orbit' } })
    api.addVocabulary.mockResolvedValueOnce({
      vocabulary: vocabulary({ terms: [entry('Orbit')] }), added: 1, merged: 0, skipped: 0,
    })
    fireEvent.click(submit)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.addVocabulary).toHaveBeenCalledTimes(2)
    expect(api.addVocabulary).toHaveBeenLastCalledWith([{ term: 'Orbit', aliases: [] }], { source: 'manual' })
  })

  it('previews what a paste will do and adds it in one call', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP')] }))
    fireEvent.click(screen.getByRole('button', { name: 'Paste list' }))
    const dialog = screen.getByRole('dialog', { name: 'Paste a vocabulary list' })
    expect(within(dialog).getByRole('button', { name: 'Add 0' })).toBeDisabled()

    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Vocabulary list' }), {
      target: { value: 'cc-haha = CC杠哈哈, 西西哈哈\nJSVMP ＝ GSVMP\nModelDial\ncc-haha' },
    })

    expect(screen.getByTestId('voice-vocabulary-bulk-summary')).toHaveTextContent(
      '2 to add · 1 already there, readings merged · duplicate lines ignored: 1',
    )
    api.addVocabulary.mockResolvedValue({ vocabulary: vocabulary(), added: 2, merged: 1, skipped: 0 })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add 2' }))

    await waitFor(() => expect(api.addVocabulary).toHaveBeenCalledWith([
      { term: 'cc-haha', aliases: ['CC杠哈哈', '西西哈哈'] },
      { term: 'JSVMP', aliases: ['GSVMP'] },
      { term: 'ModelDial', aliases: [] },
    ], { source: 'manual' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('only merges when every line is already there, and warns past the size limit', async () => {
    await renderSection(vocabulary({ terms: [entry('JSVMP')], maxTerms: 2 }))
    fireEvent.click(screen.getByRole('button', { name: 'Paste list' }))
    const box = screen.getByRole('textbox', { name: 'Vocabulary list' })

    fireEvent.change(box, { target: { value: 'jsvmp = GSVMP' } })
    expect(screen.getByRole('button', { name: 'Merge 1' })).toBeEnabled()

    fireEvent.change(box, { target: { value: 'a\nb\nc' } })
    expect(screen.getByText('The vocabulary holds at most 2 words; 2 will not be added.')).toBeInTheDocument()
  })
})
