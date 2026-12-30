import { create, type StoreApi } from 'zustand'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import {
  voiceApi,
  type VoiceVocabulary,
  type VoiceVocabularyAddResult,
  type VoiceVocabularyInput,
  type VoiceVocabularySource,
} from '@/api/voice'

type VoiceVocabularyState = {
  connectionVersion: number
  vocabulary: VoiceVocabulary | null
  loading: boolean
  /** Why the last load failed; mutations throw to their caller instead. */
  error: string | null
  load: (options?: { force?: boolean }) => Promise<void>
  add: (
    entries: VoiceVocabularyInput[],
    options?: { source?: VoiceVocabularySource; dismiss?: string[] },
  ) => Promise<VoiceVocabularyAddResult>
  update: (from: string, next: { term: string; aliases: string[] }) => Promise<void>
  remove: (term: string) => Promise<void>
  dismissSuggestion: (term: string) => Promise<void>
}

/**
 * The server took none of the entries: the vocabulary is full, or the word is
 * longer than a term may be. It answers 200 with `skipped`, so without this the
 * caller would show the word as added.
 */
export class VoiceVocabularySkippedError extends Error {
  constructor() {
    super('The vocabulary did not take the word: it is full or the word is too long')
    this.name = 'VoiceVocabularySkippedError'
  }
}

/**
 * The personal vocabulary, shared by Settings → Voice input and the composer's
 * correction notice ("add to vocabulary"), so a word added from one shows up
 * in the other without a reload.
 */
export const useVoiceVocabularyStore = create<VoiceVocabularyState>((set, get, store) => {
  subscribeConnection(() => set(forConnection(store, get().connectionVersion + 1)))
  return forConnection(store, 0)
})

function forConnection(store: StoreApi<VoiceVocabularyState>, connectionVersion: number): VoiceVocabularyState {
  const owner = connectionSignal()
  let writes: Promise<void> | null = null
  let revision = 0
  let reading: Promise<void> | null = null
  let refreshRequested = false

  // Each mutation returns the whole table. Dispatch once, in order, even
  // across different rows and callers. A failure only rejects its own caller.
  function write<T extends { vocabulary: VoiceVocabulary }>(submit: () => Promise<T>) {
    const run = async () => {
      owner.throwIfAborted()
      const result = await submit()
      owner.throwIfAborted()
      revision++
      store.setState({ vocabulary: result.vocabulary, error: null })
      return result
    }
    const request = writes ? writes.then(run) : run()
    const finish = () => {
      if (writes === settled) writes = null
    }
    const settled = request.then(finish, finish)
    writes = settled
    return request
  }

  async function read() {
    try {
      do {
        // A refresh while waiting for writes is covered by the upcoming GET.
        while (writes && !owner.aborted) await writes
        if (owner.aborted) return
        refreshRequested = false
        const startedAt = revision
        const current = () => !owner.aborted && !refreshRequested && startedAt === revision
        try {
          const vocabulary = await voiceApi.vocabulary()
          if (current()) store.setState({ vocabulary, error: null })
        } catch (error) {
          if (current()) store.setState({ error: String(error) })
        }
      } while (refreshRequested)
    } finally {
      reading = null
      if (!owner.aborted) store.setState({ loading: false })
    }
  }

  return {
    connectionVersion,
    vocabulary: null,
    loading: false,
    error: null,

    load: async (options) => {
      if (owner.aborted) return
      if (reading) {
        if (options?.force) refreshRequested = true
        return reading
      }
      if (store.getState().vocabulary && !options?.force) return
      store.setState({ loading: true })
      reading = read()
      return reading
    },

    add: async (entries, options) => {
      const input = structuredClone({ entries, options })
      const result = await write(() => voiceApi.addVocabulary(input.entries, input.options))
      if (input.entries.length > 0 && result.added === 0 && result.merged === 0) throw new VoiceVocabularySkippedError()
      return result
    },

    update: async (from, next) => {
      const input = structuredClone(next)
      await write(() => voiceApi.updateVocabulary(from, input))
    },

    remove: async (term) => {
      await write(() => voiceApi.removeVocabulary(term))
    },

    dismissSuggestion: async (term) => {
      await write(() => voiceApi.dismissSuggestion(term))
    },
  }
}

/** Vocabulary keys are case-insensitive, matching the server's store. */
export function vocabularyKey(term: string): string {
  return term.trim().replace(/\s+/g, ' ').toLowerCase()
}
