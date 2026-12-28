import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { providersApi } from '@/api/providers'
import { sessionsApi } from '@/api/sessions'
import { getComposerViewForTesting } from '@/components/chat/MentionComposer'
import { stubRangeGeometry } from '@/components/chat/composerTestUtils'
import { useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { ContentRouter } from './ContentRouter'

const saved = {
  id: 'restored', title: 'Saved tab', messageCount: 0,
  createdAt: '2026-05-01T00:00:00.000Z', modifiedAt: '2026-05-01T00:00:00.000Z',
  workDir: '/repo', workDirExists: true, projectPath: '/repo',
}

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }))
  vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: true, source: 'env' })
  vi.spyOn(sessionsApi, 'create').mockResolvedValue({ sessionId: 'created', workDir: '/draft' })
  useSettingsStore.setState({ locale: 'en' })
  useChatStore.setState({ connectToSession: vi.fn(), sendMessage: vi.fn() })
  localStorage.setItem('agentmates-open-tabs', JSON.stringify({
    openTabs: [{ sessionId: saved.id, title: saved.title, type: 'session' }],
    activeTabId: saved.id,
  }))
  return stubRangeGeometry()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
})

// Type into the editor that actually has focus, including after a tab switch.
function focusedComposer() {
  const view = getComposerViewForTesting(document.activeElement as HTMLElement)
  if (!view) throw new Error('Expected a focused composer')
  return view
}

function typeAtFocus(text: string) {
  const view = focusedComposer()
  view.dispatch(view.state.tr.insertText(text))
}

it('keeps input received on the first desktop composer focus', () => {
  const firstInput = () => typeAtFocus('MO')
  document.addEventListener('focusin', firstInput, { once: true })
  try {
    render(<ContentRouter />)
    expect(focusedComposer().dom.textContent).toBe('MO')
  } finally {
    document.removeEventListener('focusin', firstInput)
  }
})

it.each(['delayed', 'batched', 'retry', 'untouched', 'cleared'])(
  'keeps one send in the intended composer across tab restoration (%s)',
  async timing => {
    const list = vi.spyOn(sessionsApi, 'list')
    if (timing === 'retry') {
      list.mockRejectedValueOnce(new Error('offline'))
      const log = vi.spyOn(console, 'error').mockImplementationOnce(() => {})
      await useTabStore.getState().restoreTabs()
      log.mockRestore()
      expect(useTabStore.getState().pendingRestore).toBeTruthy()
    }
    let finish!: () => void
    const result = { sessions: [saved], total: 1 }
    list.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(result) }))
      .mockResolvedValue(result)
    const restore = useTabStore.getState().restoreTabs()
    render(<StrictMode><ContentRouter /></StrictMode>)
    const draft = focusedComposer()
    if (timing === 'delayed' || timing === 'retry') act(() => typeAtFocus('MO'))
    await act(async () => {
      // The response can arrive before React flushes the edit to the draft.
      if (timing === 'batched' || timing === 'cleared') typeAtFocus('MO')
      if (timing === 'cleared') draft.dispatch(draft.state.tr.delete(0, draft.state.doc.content.size))
      finish()
      await restore
    })

    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual([saved.id])
    expect(useTabStore.getState().pendingRestore).toBeNull()
    const empty = timing === 'untouched' || timing === 'cleared'
    const target = focusedComposer()
    act(() => typeAtFocus(empty ? 'MOCK_TOOL' : 'CK_TOOL'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run' })) })
    const send = vi.mocked(useChatStore.getState().sendMessage)
    expect(send.mock.calls.map(([id, text]) => [id, text])).toEqual([[empty ? saved.id : 'created', 'MOCK_TOOL']])
    expect(target === draft).toBe(!empty)
    expect(sessionsApi.create).toHaveBeenCalledTimes(empty ? 0 : 1)
  },
)
