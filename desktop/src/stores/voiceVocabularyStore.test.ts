import { beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { voiceApi, type VoiceVocabulary, type VoiceVocabularyAddResult } from '@/api/voice'
import { useVoiceVocabularyStore, VoiceVocabularySkippedError } from './voiceVocabularyStore'

vi.mock('@/api/voice', () => ({
  voiceApi: {
    vocabulary: vi.fn(),
    addVocabulary: vi.fn(),
    updateVocabulary: vi.fn(),
    removeVocabulary: vi.fn(),
    dismissSuggestion: vi.fn(),
  },
}))

const api = vi.mocked(voiceApi)
const state = useVoiceVocabularyStore.getState

function vocabulary(...terms: string[]): VoiceVocabulary {
  return {
    terms: terms.map(term => ({ term, aliases: [], source: 'manual', addedAt: '2026-11-01T00:00:00.000Z' })),
    suggestions: [],
    history: null,
    maxTerms: 500,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.resetAllMocks()
  endConnection()
  useVoiceVocabularyStore.setState({ vocabulary: null, loading: false, error: null })
})

describe('voiceVocabularyStore', () => {
  it.each(['snapshot', 'error'])('ignores a late GET %s after a confirmed edit', async outcome => {
    const old = deferred<VoiceVocabulary>()
    const saved = vocabulary('RouterKit')
    api.vocabulary.mockResolvedValueOnce(vocabulary('Router')).mockReturnValueOnce(old.promise)
    api.updateVocabulary.mockResolvedValueOnce({ vocabulary: saved })
    await state().load()
    const refresh = state().load({ force: true })
    await state().update('Router', { term: 'RouterKit', aliases: [] })
    if (outcome === 'snapshot') old.resolve(vocabulary('Router'))
    else old.reject(new Error('offline'))
    await refresh
    expect(state()).toMatchObject({ vocabulary: saved, error: null, loading: false })
    expect(api.vocabulary).toHaveBeenCalledTimes(2)
  })

  it('coalesces overlapping forced reads and lets every caller await the fresh snapshot', async () => {
    const old = deferred<VoiceVocabulary>()
    const next = deferred<VoiceVocabulary>()
    api.vocabulary.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const reads = [state().load(), state().load(), state().load({ force: true }), state().load({ force: true })]
    const completed = reads.map(read => read.then(() => state().vocabulary))
    old.resolve(vocabulary('Old'))
    await old.promise
    expect.soft(state()).toMatchObject({ vocabulary: null, loading: true })
    const fresh = vocabulary('Fresh')
    next.resolve(fresh)
    expect(await Promise.all(completed)).toEqual(reads.map(() => fresh))
    await state().load()
    expect(api.vocabulary).toHaveBeenCalledTimes(2)
    expect(state().loading).toBe(false)
  })

  it('allows a retry when the initial read fails', async () => {
    api.vocabulary.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(vocabulary('Atlas'))
    await state().load()
    expect(state()).toMatchObject({ error: 'Error: offline', vocabulary: null, loading: false })
    await state().load()
    expect(state()).toMatchObject({ error: null, vocabulary: vocabulary('Atlas'), loading: false })
  })

  it('starts one forced read after pending writes settle, including a failed write', async () => {
    const saved = deferred<{ vocabulary: VoiceVocabulary }>()
    api.removeVocabulary.mockReturnValueOnce(saved.promise)
    api.dismissSuggestion.mockRejectedValueOnce(new Error('offline'))
    const latest = vocabulary('New')
    api.vocabulary.mockResolvedValue(latest)
    const writes = Promise.allSettled([state().remove('Atlas'), state().dismissSuggestion('Old')])
    const refresh = state().load({ force: true })
    const joined = state().load({ force: true })
    expect.soft(api.vocabulary).not.toHaveBeenCalled()
    saved.resolve({ vocabulary: vocabulary() })
    expect((await writes).map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    await Promise.all([refresh, joined])
    expect(api.vocabulary).toHaveBeenCalledTimes(1)
    expect(api.vocabulary.mock.invocationCallOrder[0]).toBeGreaterThan(api.dismissSuggestion.mock.invocationCallOrder[0]!)
    expect(state()).toMatchObject({ vocabulary: latest, loading: false, error: null })
  })

  it('serializes full-table replies across add, rename, remove and dismiss using submitted inputs', async () => {
    const first = deferred<VoiceVocabularyAddResult>()
    const rename = deferred<{ vocabulary: VoiceVocabulary }>()
    const remove = deferred<{ vocabulary: VoiceVocabulary }>()
    const final = vocabulary('RouterKit')
    api.addVocabulary.mockReturnValueOnce(first.promise)
    api.updateVocabulary.mockReturnValueOnce(rename.promise)
    api.removeVocabulary.mockReturnValueOnce(remove.promise)
    api.dismissSuggestion.mockResolvedValueOnce({ vocabulary: final })

    const added = state().add([{ term: 'Router' }], { source: 'manual' })
    const next = { term: 'RouterKit', aliases: ['router kit'] }
    const updated = state().update('Router', next)
    const deleted = state().remove('Atlas')
    const dismissed = state().dismissSuggestion('Vite')
    next.aliases.push('later')
    expect.soft(api.updateVocabulary).not.toHaveBeenCalled()
    first.resolve({ vocabulary: vocabulary('Router', 'Atlas'), added: 1, merged: 0, skipped: 0 })
    await added
    await vi.waitFor(() => expect(api.updateVocabulary).toHaveBeenCalledTimes(1))
    expect.soft(api.updateVocabulary).toHaveBeenCalledWith('Router', { term: 'RouterKit', aliases: ['router kit'] })
    expect.soft(api.removeVocabulary).not.toHaveBeenCalled()
    rename.resolve({ vocabulary: vocabulary('RouterKit', 'Atlas') })
    await updated
    await vi.waitFor(() => expect(api.removeVocabulary).toHaveBeenCalledExactlyOnceWith('Atlas'))
    expect.soft(api.dismissSuggestion).not.toHaveBeenCalled()
    remove.resolve({ vocabulary: final })
    await Promise.all([deleted, dismissed])
    expect(api.dismissSuggestion).toHaveBeenCalledExactlyOnceWith('Vite')
    expect(state().vocabulary).toBe(final)
  })

  it('propagates an unknown outcome once and continues with the original correction payload', async () => {
    const unknown = deferred<{ vocabulary: VoiceVocabulary }>()
    const result = { vocabulary: vocabulary('Codex'), added: 0, merged: 1, skipped: 1 }
    api.updateVocabulary.mockReturnValueOnce(unknown.promise)
    api.addVocabulary.mockResolvedValueOnce(result)
    const saving = state().update('Atlas', { term: 'Atlas', aliases: ['at last'] })
    const entries = [{ term: 'Codex', aliases: ['coded'] }, { term: 'Too long', aliases: [] }]
    const correcting = state().add(entries, { source: 'correction' })
    entries[0]!.aliases.push('later')
    expect.soft(api.addVocabulary).not.toHaveBeenCalled()
    unknown.reject(new TypeError('response lost'))
    await expect(saving).rejects.toThrow('response lost')
    expect(await correcting).toBe(result)
    expect(api.addVocabulary).toHaveBeenCalledExactlyOnceWith(
      [{ term: 'Codex', aliases: ['coded'] }, { term: 'Too long', aliases: [] }], { source: 'correction' },
    )
    expect(api.updateVocabulary).toHaveBeenCalledTimes(1)
    expect(state().vocabulary).toBe(result.vocabulary)
  })

  it('publishes the server snapshot before reporting an entirely skipped add', async () => {
    const full = vocabulary('Atlas')
    api.addVocabulary.mockResolvedValueOnce({ vocabulary: full, added: 0, merged: 0, skipped: 1 })
    await expect(state().add([{ term: 'Codex' }], { source: 'correction' })).rejects.toBeInstanceOf(VoiceVocabularySkippedError)
    expect(state().vocabulary).toBe(full)
    expect(api.addVocabulary).toHaveBeenCalledTimes(1)
  })

  it('keeps an earlier connection’s read, refresh and finally out of the new load at the same address', async () => {
    const old = deferred<VoiceVocabulary>()
    const current = deferred<VoiceVocabulary>()
    api.vocabulary.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const original = state()
    const reads = [original.load(), original.load({ force: true })]
    endConnection()
    endConnection()
    const fresh = state().load()
    old.resolve(vocabulary('Old'))
    await Promise.all(reads)
    expect.soft(state()).toMatchObject({ vocabulary: null, loading: true, error: null })
    current.resolve(vocabulary('Current'))
    await fresh
    await original.load({ force: true })
    expect(api.vocabulary).toHaveBeenCalledTimes(2)
    expect(state()).toMatchObject({ vocabulary: vocabulary('Current'), loading: false, error: null })
  })

  it('drops unsent and captured actions on reconnect without replaying an accepted add', async () => {
    const old = deferred<VoiceVocabularyAddResult>()
    api.vocabulary.mockResolvedValueOnce(vocabulary('Atlas', 'Old'))
    await state().load()
    const original = state()
    api.addVocabulary.mockReturnValueOnce(old.promise)
    api.removeVocabulary.mockResolvedValue({ vocabulary: vocabulary() })
    const sent = original.add([{ term: 'Codex' }], { source: 'correction' })
    const queued = original.remove('Atlas')
    const settled = Promise.allSettled([sent, queued])
    endConnection()
    expect.soft(state()).toMatchObject({ vocabulary: null, loading: false, error: null })
    const fresh = vocabulary('Atlas', 'New')
    api.updateVocabulary.mockResolvedValueOnce({ vocabulary: fresh })
    await state().update('Atlas', { term: 'Atlas', aliases: ['new'] })
    expect(state().vocabulary).toBe(fresh)
    endConnection()
    api.vocabulary.mockResolvedValueOnce(fresh)
    await state().load({ force: true })
    old.resolve({ vocabulary: vocabulary('Codex', 'Old'), added: 1, merged: 0, skipped: 0 })
    const [, pending] = await settled
    expect.soft(pending).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    await expect(original.remove('Atlas')).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.removeVocabulary).not.toHaveBeenCalled()
    expect(api.addVocabulary).toHaveBeenCalledTimes(1)
    expect(api.updateVocabulary).toHaveBeenCalledTimes(1)
    expect(state().vocabulary).toBe(fresh)
  })
})
