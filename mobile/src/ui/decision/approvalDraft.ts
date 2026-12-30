import { useLayoutEffect, useRef, useState, type SetStateAction } from 'react'
import { approvalKey } from '../../core/approvalHandoff'
import type { PermissionRequest } from '../../core/types'
import { initialQuestionFlow, type QuestionFlow } from './questionFlow'

type Fields = { ownerKey?: string; note: string; flow?: QuestionFlow }
type Edit = (previous: Fields) => Fields
export type DecisionDraft = { saved: ApprovalDraft; ownerKey?: string }

export class ApprovalDraft {
  current: Fields = { note: '' }

  constructor(readonly key: number) {}

  read(ownerKey?: string): Fields {
    return this.current.ownerKey === ownerKey ? this.current : { ownerKey, note: '' }
  }

  edit(ownerKey: string | undefined, update: Edit) {
    // A socket frame can unmount the card before React flushes consecutive edits.
    this.current = update(this.read(ownerKey))
    return this.current
  }
}

/** Only editable input survives preemption. Permission choices stay on the mounted card. */
export function useApprovalDraft(draft?: DecisionDraft) {
  const saved = draft?.saved
  const ownerKey = draft?.ownerKey
  const [value, setValue] = useState<Fields>(() => saved?.read(ownerKey) ?? { note: '' })
  // Approval keys each form by request and owner. Retire its callbacks at unmount,
  // even when the next form will resume the same pending draft.
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  function edit(update: Edit) {
    if (!mounted.current) return
    setValue(saved ? saved.edit(ownerKey, update) : update)
  }
  function setNote(next: SetStateAction<string>) {
    edit(current => ({ ...current, note: typeof next === 'function' ? next(current.note) : next }))
  }
  function setFlow(update: (current: QuestionFlow) => QuestionFlow) {
    edit(current => ({ ...current, flow: update(current.flow ?? initialQuestionFlow()) }))
  }
  return { ...value, setNote, setFlow }
}

/** Each chat keeps drafts only while the same request and payload remain pending. */
export class ApprovalDrafts {
  private entries = new Map<string, { request: PermissionRequest; draft: ApprovalDraft }>()
  private sequence = 0

  reconcile(requests: PermissionRequest[]) {
    if (!this.entries.size) return
    const pending = new Map(requests.map(request => [approvalKey(request), request]))
    for (const [key, entry] of this.entries) {
      const current = pending.get(key)
      const previous = entry.request
      if (current === previous) continue
      if (!current || current.agentId !== previous.agentId || current.toolName !== previous.toolName ||
          current.toolUseId !== previous.toolUseId || current.parentToolUseId !== previous.parentToolUseId ||
          JSON.stringify(current.input) !== JSON.stringify(previous.input)) {
        this.entries.delete(key)
      } else entry.request = current
    }
  }

  forRequest(request: PermissionRequest) {
    const key = approvalKey(request)
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { request, draft: new ApprovalDraft(++this.sequence) }
      this.entries.set(key, entry)
    }
    return entry.draft
  }
}
