import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../api/client'
import { connectionSignal } from '../../api/connectionLifetime'
import { useTranslation } from '../../i18n'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { randomRequestId } from '../../lib/requestId'
import { useSessionStore, type CreateSessionOptions } from '../../stores/sessionStore'
import { ConfirmDialog } from '../ui/ConfirmDialog'

type CreationDraft = {
  pendingId?: string
  signal?: AbortSignal
  current(): boolean
  save(requestId?: string): void
}

// The native bridge also uses 400 for unreadable responses. Only a validation
// error (or a legacy message-only refusal) proves no session was created.
function rejectedCreation({ status, body }: ApiError) {
  if (status !== 400 || !body || typeof body !== 'object') return false
  const { code, error, message } = body as Record<string, unknown>
  return (code ?? error) === 'BAD_REQUEST' ||
    (code === undefined && error === undefined && typeof message === 'string' && !!message.trim())
}

// Project drafts and empty-chat replacements share the same server operation.
// Only persist its lookup key. The server checks today's visible launch options
// against the receipt, so a stored draft cannot grant permissions on restore.
export function useDraftSessionCreation(editor: number | string | null) {
  const t = useTranslation()
  const create = useSessionStore(state => state.createSession)
  const active = useRef<AbortController | null>(null)
  const [prompt, setPrompt] = useState<{ editor: typeof editor; finish(confirmed: boolean): void }>()
  useEffect(() => () => {
    active.current?.abort()
    active.current = null
  }, [editor])

  const createSession = useCallback(async (
    workDir?: string,
    options?: Omit<CreateSessionOptions, 'requestId' | 'recoverOnly'>,
    draft?: CreationDraft,
  ) => {
    const workspace = getPhoneWorkspace()
    if (!draft) return create(workDir, options)
    if (!workspace || draft.signal?.aborted || !draft.current()) return null
    const previous = draft.pendingId
    if (!workspace.durableDrafts && !previous) return create(workDir, options)
    if (active.current || (previous && workspace.creating.has(previous))) throw new Error(t('empty.createWaiting'))
    const owner = connectionSignal()
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    const cancel = () => controller.abort()
    owner.addEventListener('abort', cancel)
    draft.signal?.addEventListener('abort', cancel)
    const current = () => !signal.aborted && getPhoneWorkspace() === workspace && draft.current()
    if (previous) workspace.creating.add(previous)
    let requestId: string | undefined
    try {
      if (previous) {
        try {
          return await create(workDir, { ...options, requestId: previous, recoverOnly: true })
        } catch (error) {
          if (!current()) return null
          // An older computer rejects this route. Never fall back to a create on a network error.
          if (!workspace.durableDrafts || !(error instanceof ApiError) || ![404, 405, 409].includes(error.status)) throw error
          const confirmed = await new Promise<boolean>(resolve => {
            const dismiss = () => finish(false)
            function finish(value: boolean) {
              signal.removeEventListener('abort', dismiss)
              setPrompt(undefined)
              resolve(value)
            }
            signal.addEventListener('abort', dismiss, { once: true })
            setPrompt({ editor, finish })
          })
          if (!confirmed || !current()) return null
        }
      }
      requestId = randomRequestId()
      workspace.creating.add(requestId)
      let committed: boolean
      try {
        draft.save(requestId)
        committed = await workspace.flushDrafts(signal)
      } catch {
        committed = false
      }
      if (owner.aborted || getPhoneWorkspace() !== workspace || !draft.current()) return null
      if (!committed || signal.aborted) {
        // The POST has not started, so the previous receipt still owns this draft.
        draft.save(previous)
        if (signal.aborted) return null
        throw new Error(t('chat.phoneDraftSaveFailed'))
      }
      try {
        return await create(workDir, { ...options, requestId })
      } catch (error) {
        if (error instanceof ApiError && rejectedCreation(error) && current()) draft.save()
        if (!(error instanceof ApiError) && current()) throw new Error(t('empty.createUnconfirmed'))
        throw error
      }
    } finally {
      owner.removeEventListener('abort', cancel)
      draft.signal?.removeEventListener('abort', cancel)
      if (active.current === controller) active.current = null
      if (requestId) workspace.creating.delete(requestId)
      if (previous) workspace.creating.delete(previous)
    }
  }, [create, editor, t])

  const creationDialog = prompt && prompt.editor === editor && (
    <ConfirmDialog
      open
      title={t('empty.createReview')}
      body={t('empty.createReviewBody')}
      cancelLabel={t('empty.keepEditing')}
      confirmLabel={t('empty.createAnother')}
      confirmVariant="primary"
      onClose={() => prompt.finish(false)}
      onConfirm={() => prompt.finish(true)}
    />
  )
  return { createSession, creationDialog }
}
