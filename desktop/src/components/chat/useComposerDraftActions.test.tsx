import { act, cleanup, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionsApi, type PromptHistoryItem } from '@/api/sessions'
import type { ComposerMention } from '@/lib/composerMentions'
import { setWorkbenchPreference, useWorkbenchPreferences } from '@/stores/workbenchPreferences'
import { useComposerDraftActions } from './useComposerDraftActions'

const original = {
  text: 'review @README.md please',
  mentions: [{ label: 'README.md', path: '/repo/README.md', isDirectory: false, tokenOrdinal: 0 }],
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('echoflow-prompt-history-arrows')
  useWorkbenchPreferences.setState(useWorkbenchPreferences.getInitialState(), true)
})

function setup(local = true) {
  const editor = { current: {
    focus: vi.fn(), hasFocus: () => false, isSelectionAtBoundary: () => true,
    getSelectionOffsets: () => ({ start: 0, end: 0 }), setSelectionOffsets: vi.fn(),
    insertTextAtOffsets: vi.fn(), replaceContent: vi.fn(), getModelContent: () => '',
  } }
  const history = vi.spyOn(sessionsApi, 'promptHistory').mockResolvedValue({ entries: [] })
  const append = vi.spyOn(sessionsApi, 'appendPrompt').mockResolvedValue({ ok: true })
  const initialProps = { sessionId: 'current', blocked: false }
  const view = renderHook(({ sessionId, blocked }) => {
    const [draft, setDraft] = useState<{ text: string; mentions: ComposerMention[] }>(original)
    const actions = useComposerDraftActions({
      editor, ...draft, sessionId, blocked, menuOpen: false,
      update: (text, mentions) => setDraft({ text, mentions }),
      messages: local ? [{ id: 'earlier', timestamp: 1, type: 'user_text', content: 'earlier prompt' }] : [],
    })
    return { actions, draft, setDraft }
  }, { initialProps })
  function key(key: 'ArrowUp' | 'ArrowDown') {
    const event = new KeyboardEvent('keydown', { key, cancelable: true })
    act(() => { view.result.current.actions.onKeyDown(event) })
    return event.defaultPrevented
  }
  return { ...view, key, editor, history, append }
}

it('prompt history arrows leave the caret alone when off and still record sends', () => {
  setWorkbenchPreference('promptHistoryArrows', false)
  const { result, key, history, append } = setup()
  expect(key('ArrowUp')).toBe(false)
  expect(key('ArrowDown')).toBe(false)
  expect(history).not.toHaveBeenCalled()
  expect(result.current.draft).toEqual(original)
  result.current.actions.remember('current', original.text)
  expect(append).toHaveBeenCalledExactlyOnceWith({ sessionId: 'current', display: original.text })
})

it.each(['visible', 'hidden', 'edited'])('prompt history arrows restore only an untouched preview with its file pill (%s)', state => {
  const { key, result, editor, rerender } = setup()
  expect(key('ArrowUp')).toBe(true)
  expect(result.current.draft).toEqual({ text: 'earlier prompt', mentions: [] })
  const edit = { text: 'new edit', mentions: [] }
  if (state === 'edited') act(() => result.current.setDraft(edit))
  if (state === 'hidden') rerender({ sessionId: 'current', blocked: true })
  act(() => setWorkbenchPreference('promptHistoryArrows', false))
  expect(result.current.draft).toEqual(state === 'edited' ? edit : original)
  expect(editor.current.focus).not.toHaveBeenCalled()
  expect(key('ArrowDown')).toBe(false)
})

it('prompt history arrows retire a pending read even if re-enabled immediately', async () => {
  const { key, result, history } = setup(false)
  let finish!: (value: { entries: PromptHistoryItem[] }) => void
  history.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  expect(key('ArrowUp')).toBe(true)
  const signal = history.mock.calls[0]![1]
  expect(signal.aborted).toBe(false)
  act(() => {
    setWorkbenchPreference('promptHistoryArrows', false)
    expect(signal.aborted).toBe(true)
    setWorkbenchPreference('promptHistoryArrows', true)
  })
  await act(async () => finish({ entries: [{ display: 'late', timestamp: 1 }] }))
  expect(result.current.draft).toEqual(original)
  history.mockResolvedValueOnce({ entries: [{ display: 'fresh', timestamp: 2 }] })
  await act(async () => { key('ArrowUp') })
  expect(result.current.draft.text).toBe('fresh')
  expect(key('ArrowDown')).toBe(true)
  expect(result.current.draft).toEqual(original)
})

it('prompt history arrows never restore the previous session on a later preference change', () => {
  const { key, result, rerender } = setup()
  expect(key('ArrowUp')).toBe(true)
  rerender({ sessionId: 'other', blocked: false })
  act(() => setWorkbenchPreference('promptHistoryArrows', false))
  expect(result.current.draft.text).toBe('earlier prompt')
  expect(key('ArrowUp')).toBe(false)
})
