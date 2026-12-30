import { useCallback, useRef, useState } from 'react'
import { matchPromptCommand, type PromptCommandSelection } from '../../../../src/shared/promptCommand'

type ComposerText = { input: string; selectedCommand?: PromptCommandSelection }

/** Text edits may keep a menu pick. Replacing the draft requires its own explicit pick. */
export function useComposerText(initial?: ComposerText) {
  const [draft, setDraft] = useState<ComposerText>(() => ({
    input: initial?.input ?? '',
    selectedCommand: matchPromptCommand(initial?.input ?? '', initial?.selectedCommand),
  }))
  const current = useRef(draft)
  const setInput = useCallback((input: string, selection: PromptCommandSelection | null = current.current.selectedCommand ?? null) => {
    const selectedCommand = matchPromptCommand(input, selection)
    const next = { input, selectedCommand }
    current.current = next
    setDraft(next)
  }, [])
  return { ...draft, current, setInput }
}
