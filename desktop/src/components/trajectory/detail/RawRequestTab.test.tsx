import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TraceCallRecord } from '../../../types/trace'
import type { TraceCallsNear, TrajectoryRow } from '../../../types/trajectory'

const getTraceCallsNear = vi.fn<(sessionId: string, from: string, to: string, options: { signal: AbortSignal }) => Promise<TraceCallsNear>>()
const getTraceCall = vi.fn<(sessionId: string, callId: string, at?: string) => Promise<{ call: TraceCallRecord }>>()

vi.mock('../../../api/trajectory', () => ({
  trajectoryApi: {
    getTraceCallsNear: (...args: Parameters<typeof getTraceCallsNear>) => getTraceCallsNear(...args),
  },
}))

vi.mock('../../../api/sessions', () => ({
  sessionsApi: {
    getTraceCall: (sessionId: string, callId: string, at?: string) => getTraceCall(sessionId, callId, at),
  },
}))

import { RawRequestTab } from './RawRequestTab'
import { TrajectoryTable } from '../TrajectoryTable'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import { useUIStore } from '@/stores/uiStore'
import { FindInPageModal } from '@/components/search/FindInPageModal'
import { registerConversationFindController } from '@/components/search/conversationFindBridge'
import { clearTraceCallCache } from '../../../lib/trace/callCache'
import { resetTraceSectionState } from '@/components/trace/detail/Section'
import { useSettingsStore } from '../../../stores/settingsStore'

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 4, 10, 0, 0) + seconds * 1000).toISOString()

const ROW: TrajectoryRow = {
  id: 'a:msg_1',
  kind: 'assistant',
  turn: 1,
  ts: at(5),
  endTs: at(8),
  startTs: at(1),
  preview: 'Checking',
  loc: [[0, 10]],
  model: 'claude-x',
}

const REQUEST = {
  model: 'claude-x',
  system: [{ type: 'text', text: 'You are the harness system prompt.' }],
  tools: [{ name: 'Bash', description: 'Run commands', input_schema: { type: 'object' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nSkills available: pdf\n</system-reminder>' }, { type: 'text', text: 'Build the console' }] },
  ],
  max_tokens: 1024,
}

function call(id: string, start: number, end: number, extra: Partial<TraceCallRecord> = {}): TraceCallRecord {
  return {
    id,
    sessionId: 's1',
    source: 'anthropic',
    model: 'claude-x',
    status: 'ok',
    startedAt: at(start),
    completedAt: at(end),
    request: { method: 'POST', url: 'https://api/v1/messages', headers: {}, body: { contentType: 'json', bytes: 10, sha256: 'x', preview: '', truncated: false } },
    ...extra,
  }
}

describe('RawRequestTab', () => {
  const setTraceCaptureEnabled = vi.fn(async () => {})

  beforeEach(() => {
    getTraceCallsNear.mockReset()
    getTraceCall.mockReset()
    setTraceCaptureEnabled.mockClear()
    clearTraceCallCache()
    resetTraceSectionState()
    useSettingsStore.setState({ locale: 'en', traceCapture: { enabled: true, storageDir: '/tmp' }, setTraceCaptureEnabled })
  })

  describe('finding request text', () => {
    const highlights = new Map<string, Set<Range>>()
    const active = () => highlights.get('cc-find-active')?.values().next().value
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')

    beforeEach(() => {
      highlights.clear()
      vi.stubGlobal('CSS', { ...globalThis.CSS, highlights })
      vi.stubGlobal('Highlight', Set)
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    })

    function captured(messages: unknown[], id = 'match') {
      const shell = call(id, 1, 8)
      const preview = JSON.stringify({ ...REQUEST, messages })
      const request = { ...shell.request, body: { ...shell.request.body, preview } }
      getTraceCallsNear.mockResolvedValue({ captured: true, calls: [shell], locs: { [id]: '100-500' } })
      getTraceCall.mockResolvedValue({ call: { ...shell, request } })
    }

    it('finds folded text in reading order without mounting the whole request and restores the manual fold', async () => {
      const messages = Array.from({ length: 21 }, (_, index) => ({
        role: 'user', content: `line ${index}`,
      }))
      messages[4]!.content = 'first amber, second amber'
      messages[14]!.content = 'third amber'
      messages[20]!.content = 'last amber'
      captured(messages)
      const view = (open: boolean) => (
        <>
          <RawRequestTab sessionId="s1" row={ROW} />
          <FindInPageModal open={open} onClose={() => {}} />
        </>
      )
      const root = render(view(true))
      await screen.findByText('Show 13 earlier messages')
      expect(screen.getAllByTestId('trace-message-user')).toHaveLength(8)
      const field = screen.getByRole('searchbox', { name: 'Find' })
      fireEvent.change(field, { target: { value: 'amber' } })
      await screen.findByText('1 / 4')
      expect(active()?.startContainer.textContent).toBe('first amber, second amber')
      expect(active()?.startOffset).toBe(6)
      expect(screen.queryByText('line 9')).not.toBeInTheDocument()
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(active()?.startOffset).toBe(20)
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(active()?.startContainer.textContent).toBe('third amber')
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(active()?.startContainer.textContent).toBe('last amber')
      fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
      expect(active()?.startContainer.textContent).toBe('third amber')

      root.rerender(view(false))
      expect(highlights.size).toBe(0)
      expect(screen.getAllByTestId('trace-message-user')).toHaveLength(8)
      expect(screen.getByText('Show 13 earlier messages')).toBeInTheDocument()
      expect(getTraceCall).toHaveBeenCalledExactlyOnceWith('s1', 'match', '100-500')
    })

    it('hands an open search back to the retained chat and drops hits on a different exchange', async () => {
      captured(Array.from({ length: 21 }, (_, index) => ({ role: 'user', content: index === 6 ? 'violet hidden' : 'ordinary' })))
      const chat = { search: vi.fn(() => 2), navigate: vi.fn(), clear: vi.fn() }
      const releaseChat = registerConversationFindController(chat)
      const view = (visible: boolean, row = ROW) => (
        <>
          <div className={visible ? 'hidden' : 'contents'}>retained chat</div>
          <div data-testid="session-trajectory-panel" className={visible ? 'flex' : 'hidden'}>
            <RawRequestTab sessionId="s1" row={row} />
          </div>
          <FindInPageModal open onClose={() => {}} />
        </>
      )
      try {
        const root = render(view(true))
        await screen.findByText('Show 13 earlier messages')
        const field = screen.getByRole('searchbox', { name: 'Find' })
        fireEvent.change(field, { target: { value: 'violet' } })
        await waitFor(() => expect(active()?.toString()).toBe('violet'))
        expect(chat.search).not.toHaveBeenCalled()

        root.rerender(view(false))
        await screen.findByText('1 / 2')
        expect(active()).toBeUndefined()
        expect(screen.queryByText('violet hidden')).not.toBeInTheDocument()
        fireEvent.keyDown(field, { key: 'Enter' })
        expect(chat.navigate).toHaveBeenCalledWith(1)

        root.rerender(view(true))
        await waitFor(() => expect(active()?.toString()).toBe('violet'))
        expect(chat.clear).toHaveBeenCalled()
        expect(getTraceCall).toHaveBeenCalledTimes(1)
        chat.search.mockClear()
        captured([{ role: 'user', content: 'new exchange' }], 'second')
        root.rerender(view(true, { ...ROW, id: 'a:msg_2' }))
        await screen.findByText('new exchange')
        await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent(/^0$/))
        expect(chat.search).not.toHaveBeenCalled()
        expect(active()).toBeUndefined()
        expect(getTraceCall).toHaveBeenCalledTimes(2)
      } finally {
        act(() => releaseChat())
      }
    })

    it('returns from the shell find bar to the same table option only while it is selected and visible', async () => {
      captured(Array.from({ length: 21 }, (_, i) => ({ role: 'user', content: i === 4 ? 'ochre hidden' : 'plain' })))
      const closeDetail = vi.fn()
      const previous = useUIStore.getState().activeModal
      function Shell({ visible, selected }: { visible: boolean; selected: boolean }) {
        useKeyboardShortcuts()
        const open = useUIStore(state => state.activeModal === 'findInPage')
        return <>
          <div data-testid="trajectory-view" hidden={!visible}>
            <TrajectoryTable
              items={[{ type: 'row', key: ROW.id, row: ROW, turnStart: false, hiddenTools: null }]}
              selectedId={selected ? ROW.id : null} collapsedTurns={new Set()} terms={[]} running={false}
              onSelect={() => {}} onToggleTurn={() => {}} onEscape={closeDetail} scrollRequest={null}
            />
            {selected && <RawRequestTab sessionId="s1" row={ROW} />}
          </div>
          <FindInPageModal open={open} onClose={useUIStore.getState().closeModal} />
        </>
      }
      const root = render(<Shell visible selected />)
      try {
        await screen.findByText('Show 13 earlier messages')
        const table = screen.getByRole('listbox')
        table.focus()
        fireEvent.keyDown(table, { key: 'f', ctrlKey: true })
        const field = screen.getByRole('searchbox', { name: 'Find' })
        await waitFor(() => expect(field).toHaveFocus())
        fireEvent.change(field, { target: { value: 'ochre' } })
        await screen.findByText('1 / 1')
        fireEvent.keyDown(field, { key: 'Escape' })
        expect(table).toHaveFocus()
        expect(table).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { selected: true }).id)
        expect(closeDetail).not.toHaveBeenCalled()
        expect(screen.getByText('Show 13 earlier messages')).toBeVisible()

        fireEvent.keyDown(table, { key: 'f', ctrlKey: true })
        await waitFor(() => expect(screen.getByPlaceholderText('Find')).toHaveFocus())
        root.rerender(<Shell visible={false} selected />)
        fireEvent.click(screen.getByRole('button', { name: 'Close find bar' }))
        expect(table).not.toHaveFocus()
        root.rerender(<Shell visible selected />)
        table.focus()
        fireEvent.keyDown(table, { key: 'f', ctrlKey: true })
        await waitFor(() => expect(screen.getByPlaceholderText('Find')).toHaveFocus())
        root.rerender(<Shell visible selected={false} />)
        fireEvent.click(screen.getByRole('button', { name: 'Close find bar' }))
        expect(table).not.toHaveFocus()
      } finally {
        root.unmount()
        useUIStore.setState({ activeModal: previous })
      }
    })

    it('excludes the covered ledger and returns to the visible request tab in a drawer', async () => {
      captured(Array.from({ length: 21 }, (_, i) => ({ role: 'user', content: i === 7 ? 'ochre match' : 'ordinary' })))
      const view = (open: boolean) => (
        <div data-testid="trajectory-view">
          <div data-testid="trajectory-table" role="listbox" tabIndex={0}>
            <div role="option" aria-selected="true">ochre ledger</div>
          </div>
          <aside data-testid="trajectory-detail" data-mode="drawer">
            <button type="button" role="tab" aria-selected="true">Request</button>
            <RawRequestTab sessionId="s1" row={ROW} />
          </aside>
          <FindInPageModal open={open} onClose={() => {}} />
        </div>
      )
      const root = render(view(false))
      await screen.findByText('Show 13 earlier messages')
      const tab = screen.getByRole('tab')
      tab.focus()
      root.rerender(view(true))
      const field = screen.getByPlaceholderText('Find')
      await waitFor(() => expect(field).toHaveFocus())
      fireEvent.change(field, { target: { value: 'ochre' } })
      await screen.findByText('1 / 1')
      expect(active()?.startContainer.textContent).toBe('ochre match')
      fireEvent.click(screen.getByText('Show 12 earlier messages'))
      expect(active()?.toString()).toBe('ochre')
      expect(active()?.startContainer.isConnected).toBe(true)
      root.rerender(view(false))
      expect(screen.getAllByTestId('trace-message-user')).toHaveLength(21)
      expect(tab).toHaveFocus()
    })

    it('centres the actual occurrence in a long result and stops counting at the search limit', async () => {
      const output = 'header\n'.repeat(500) + 'ochre '.repeat(1200)
      const messages = Array.from({ length: 300 }, (_, index) => ({
        role: 'user', content: index === 150 ? [{ type: 'tool_result', content: output }] : 'plain',
      }))
      captured(messages)
      const bounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
      Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
        configurable: true, value: () => new DOMRect(0, 4000, 20, 12),
      })
      try {
        render(<>
          <div role="tabpanel" className="overflow-y-auto"><RawRequestTab sessionId="s1" row={ROW} /></div>
          <FindInPageModal open onClose={() => {}} />
        </>)
        await screen.findByText('Show 292 earlier messages')
        const panel = screen.getByRole('tabpanel')
        Object.defineProperty(panel, 'clientHeight', { value: 500 })
        const field = screen.getByRole('searchbox', { name: 'Find' })
        fireEvent.change(field, { target: { value: 'ochre' } })
        await screen.findByText('1 / 1000')
        expect(screen.getAllByTestId('trace-message-user')).toHaveLength(9)
        expect(active()?.startOffset).toBe(3500)
        expect(panel.scrollTop).toBeGreaterThan(3500)
        expect(panel.scrollTop).toBeLessThan(4000)
        fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
        expect(screen.getByText('1000 / 1000')).toBeTruthy()
        expect(active()?.startOffset).toBe(3500 + 999 * 6)
      } finally {
        if (bounds) Object.defineProperty(Range.prototype, 'getBoundingClientRect', bounds)
        else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
      }
    })

    it('searches the visible fallback only after a failed read and clears it before verifying a retry', async () => {
      const shell = call('fallback', 1, 8)
      const messages = Array.from({ length: 21 }, (_, i) => ({ role: 'user', content: i === 11 ? 'ochre preview' : 'line' }))
      shell.request.body.preview = JSON.stringify({ messages })
      getTraceCallsNear.mockResolvedValue({ captured: true, calls: [shell], locs: { fallback: '80-160' } })
      let fail!: (error: Error) => void
      let resolve!: (value: { call: TraceCallRecord }) => void
      getTraceCall.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
        .mockReturnValueOnce(new Promise(done => { resolve = done }))
      render(<><RawRequestTab sessionId="s1" row={ROW} /><FindInPageModal open onClose={() => {}} /></>)
      await screen.findByTestId('trace-detail-loading')
      fireEvent.change(screen.getByRole('searchbox', { name: 'Find' }), { target: { value: 'ochre' } })
      await screen.findByText('0')
      await act(async () => fail(new TypeError('offline')))
      await screen.findByText('1 / 1')
      expect(active()?.startContainer.textContent).toBe('ochre preview')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText('0')
      expect(active()).toBeUndefined()
      await act(async () => resolve({ call: { ...shell, sessionId: 'different' } }))
      expect(screen.getByText(/No captured call matches/)).toBeVisible()
      expect(screen.getByText('0')).toBeVisible()
      expect(getTraceCall.mock.calls).toEqual([['s1', 'fallback', '80-160'], ['s1', 'fallback', '80-160']])
    })

    it('can reveal a literal Markdown source match that has no text node in the formatted message', async () => {
      captured(Array.from({ length: 21 }, (_, i) => ({
        role: 'assistant', content: i === 7 ? 'the **ochre** label' : 'ordinary',
      })))
      render(<><RawRequestTab sessionId="s1" row={ROW} /><FindInPageModal open onClose={() => {}} /></>)
      await screen.findByText('Show 13 earlier messages')
      const field = screen.getByPlaceholderText('Find')
      fireEvent.change(field, { target: { value: '**ochre**' } })
      await screen.findByText('1 / 1')
      expect(active()?.toString()).toBe('**ochre**')
      fireEvent.change(field, { target: { value: 'ochre' } })
      await waitFor(() => expect(active()?.startContainer.parentElement?.tagName).toBe('STRONG'))
    })

    it('returns search to a retained request even when there is no underlying chat', async () => {
      captured(Array.from({ length: 21 }, (_, i) => ({ role: 'user', content: i === 4 ? 'ochre hidden' : 'ordinary' })))
      const view = (hidden: boolean) => (
        <>
          <div data-testid="session-trajectory-panel" aria-hidden={hidden}>
            <RawRequestTab sessionId="s1" row={ROW} />
          </div>
          <FindInPageModal open onClose={() => {}} />
        </>
      )
      const root = render(view(false))
      await screen.findByText('Show 13 earlier messages')
      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'ochre' } })
      await screen.findByText('1 / 1')
      root.rerender(view(true))
      await screen.findByText('0')
      expect(active()).toBeUndefined()
      root.rerender(view(false))
      await waitFor(() => expect(active()?.startContainer.textContent).toBe('ochre hidden'))
      expect(getTraceCall).toHaveBeenCalledTimes(1)
    })

    it('opens only the matching bodies and keeps manual section choices after clearing', async () => {
      const rows = Array.from({ length: 250 }, (_, index) => ({ role: 'assistant', content: [{ type: 'text', text: `item ${index}` }] }))
      captured([
        { role: 'user', content: [{ type: 'text', text: '<system-reminder>amber header\nbody</system-reminder>' }] },
        ...rows.slice(0, 70),
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'amber thought' }] },
        { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'amber output' }] }] },
        ...rows.slice(70),
      ])
      render(<><RawRequestTab sessionId="s1" row={ROW} /><FindInPageModal open onClose={() => {}} /></>)
      const section = await screen.findByRole('button', { name: /^Messages/ })
      fireEvent.click(section)
      fireEvent.click(screen.getByRole('button', { name: /^System prompt/ }))
      const field = screen.getByRole('searchbox', { name: 'Find' })
      fireEvent.change(field, { target: { value: 'amber' } })
      await screen.findByText('1 / 3')
      expect(active()?.startContainer.textContent).toContain('<system-reminder>')
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(active()?.startContainer.textContent).toBe('amber thought')
      expect(screen.getByRole('button', { name: /thinking/ })).toHaveAttribute('aria-expanded', 'true')
      expect(section).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getAllByTestId(/^trace-message-/)).toHaveLength(9)
      fireEvent.keyDown(field, { key: 'Enter' })
      expect(active()?.startContainer.textContent).toBe('amber output')
      expect(screen.queryByText('amber thought')).toBeNull()
      fireEvent.change(field, { target: { value: '' } })
      await waitFor(() => expect(section).toHaveAttribute('aria-expanded', 'false'))
      expect(active()).toBeUndefined()
      expect(screen.getByText('You are the harness system prompt.')).toBeVisible()
      expect(getTraceCall).toHaveBeenCalledTimes(1)
    })
  })

  it('shows the captured request and response of the closest call', async () => {
    getTraceCallsNear.mockResolvedValue({ captured: true, revisionToken: 'rev-1', calls: [call('early', 0.5, 2), call('match', 1, 8)], locs: { match: '9000-12000' } })
    getTraceCall.mockResolvedValue({
      call: call('match', 1, 8, {
        request: {
          method: 'POST',
          url: 'https://api/v1/messages',
          headers: { 'content-type': 'application/json' },
          body: { contentType: 'json', bytes: 100, sha256: 'x', preview: JSON.stringify(REQUEST), truncated: false },
          semantic: { version: 1, request: REQUEST },
        },
        response: {
          status: 200,
          headers: {},
          body: { contentType: 'json', bytes: 50, sha256: 'y', preview: JSON.stringify({
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '', signature: 'signed' }, { type: 'text', text: 'Response from the model' }],
            stop_reason: 'end_turn',
          }), truncated: false },
        },
      }),
    })
    render(<RawRequestTab sessionId="s1" row={ROW} />)

    expect(await screen.findByText(/Closest captured call by time/)).toBeInTheDocument()
    // The detail fetches the call in its own effect, so only its rendered body proves the request was made.
    expect(await screen.findByText('Response from the model')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Thinking.*0 chars/i })).not.toBeInTheDocument()
    // The record locator reaches calls beyond the capture's indexed window.
    expect(getTraceCall).toHaveBeenCalledWith('s1', 'match', '9000-12000')
    // Where the call went and with which model sit at the top.
    expect(screen.getByTestId('trajectory-request-endpoint')).toHaveTextContent(/POST\s*https:\/\/api\/v1\/messages/)
    expect(screen.getByTestId('trajectory-request-model')).toHaveTextContent('claude-x')
    expect(screen.getByTestId('trajectory-request-summary')).toHaveTextContent('HTTP 200')
    expect(screen.getByText('end_turn')).toBeInTheDocument()
    // The harness-injected reminder is split out of the conversation.
    expect(screen.getByText('Injected context')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /System prompt/ }))
    expect(await screen.findByText('You are the harness system prompt.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Response/ }))
    expect(screen.queryByText('Response from the model')).not.toBeInTheDocument()
    expect(screen.getByTestId('trajectory-request-summary')).toHaveTextContent('HTTP 200')
    fireEvent.click(screen.getByRole('button', { name: /Tools/ }))
    const tools = screen.getByRole('button', { name: /Tools/ }).closest('section') ?? document.body
    expect(within(tools as HTMLElement).getByRole('button', { name: 'Bash' })).toBeInTheDocument()
  })

  it('loads the selected agent exchange and re-matches when only the owner changes', async () => {
    const worker = call('worker', 1, 7, { metadata: { agentId: 'agent-w' }, querySource: 'agent:custom' })
    const main = call('main', 1, 8, { querySource: 'sdk' })
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [main, worker], locs: { worker: '10-80', main: '80-160' } })
    getTraceCall.mockImplementation(async (_sessionId, id) => ({ call: id === 'worker' ? worker : main }))
    const view = render(<RawRequestTab sessionId="s1" row={ROW} agentId="w" />)
    await screen.findByTestId('trajectory-request-endpoint')
    expect(getTraceCall.mock.calls).toEqual([['s1', 'worker', '10-80']])
    view.rerender(<RawRequestTab sessionId="s1" row={ROW} />)
    await screen.findByTestId('trajectory-request-endpoint')
    expect(getTraceCall.mock.calls.at(-1)).toEqual(['s1', 'main', '80-160'])
  })

  const identified = { ...ROW, requestId: 'req-a' }
  const agentCall = call('round', 1, 7, { querySource: 'agent:custom', metadata: { agentId: 'agent-a', requestId: 'req-a' } })
  const response = {
    status: 200, headers: { 'Request-Id': 'req-a' },
    body: { ...agentCall.request.body, preview: JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'Selected reply' }] }) },
  }

  it.each([
    ['explicit pending', { status: 'pending', response, error: { name: 'Error', message: 'stale failure' } }],
    ['missing completion', { status: undefined, completedAt: undefined }],
    ['invalid completion', { status: undefined, completedAt: 'invalid' }],
  ] as const)('keeps %s waiting without requesting a detail', async (_, fields) => {
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [{ ...agentCall, ...fields }] })
    getTraceCall.mockResolvedValue({ call: { ...agentCall, response } })
    render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    await screen.findByTestId('trajectory-request-summary')
    expect(screen.getByText(/Waiting for the model response/)).toBeVisible()
    expect(screen.queryByText('stale failure')).toBeNull()
    expect(getTraceCall).not.toHaveBeenCalled()
  })

  it('reports a completed empty HTTP response without a legacy truncation warning', async () => {
    const empty = { ...agentCall, status: undefined, response: { ...response, body: {
      ...response.body, preview: '', bytes: 0, contentType: 'empty' as const,
    } } }
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [empty] })
    getTraceCall.mockResolvedValue({ call: empty })
    render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    await screen.findByTestId('trajectory-request-summary')
    expect(screen.getByText('No response body captured')).toBeVisible()
    expect(screen.queryByText(/Legacy truncated/)).toBeNull()
    expect(getTraceCall).toHaveBeenCalledOnce()
  })

  it('retries the same locator after a disconnect and verifies the recovered detail', async () => {
    const shell = call('round', 1, 7, { ...agentCall, request: { ...agentCall.request, url: '', method: '' } })
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [shell], locs: { round: '31-72' } })
    getTraceCall.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce({ call: { ...agentCall, response } })
    render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    await screen.findByTestId('trace-llm-detail')
    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.queryByText('No response body captured')).toBeNull()
    expect(screen.queryByText(/Legacy truncated/)).toBeNull()
    fireEvent.click(retry)
    expect(await screen.findByText('Selected reply')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(getTraceCallsNear).toHaveBeenCalledOnce()
    expect(getTraceCall.mock.calls).toEqual([['s1', 'round', '31-72'], ['s1', 'round', '31-72']])
  })

  it('shows the verified response even when a parallel exchange ends closer', async () => {
    const other = call('other', 1, 8, { metadata: { agentId: 'agent-b', requestId: 'req-b' } })
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [other, agentCall], locs: { round: '31-72' } })
    getTraceCall.mockResolvedValue({ call: { ...agentCall, metadata: { agentId: 'a' }, response } })
    render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    expect(await screen.findByText('Selected reply')).toBeVisible()
    expect(getTraceCall.mock.calls).toEqual([['s1', 'round', '31-72']])
    expect(screen.queryByText(/Closest captured call by time/)).toBeNull()
  })

  it.each([
    ['request', { response: { ...response, headers: { 'request-id': 'req-b' } } }],
    ['owner', { metadata: { agentId: 'agent-b' } }],
    ['record', { id: 'different' }],
    ['session', { sessionId: 'different' }],
    ['start time', { startedAt: at(2) }],
    ['source', { querySource: 'sdk' }],
    ['missing request identity', { metadata: { agentId: 'a' }, response: { ...response, headers: {} } }],
  ] as const)('does not show a hydrated record after a change of %s', async (_, change) => {
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [agentCall] })
    getTraceCall.mockResolvedValue({ call: { ...agentCall, response, ...change } })
    render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    await waitFor(() => expect(getTraceCall).toHaveBeenCalledOnce())
    expect(screen.queryByText('Selected reply')).toBeNull()
    expect(screen.queryByTestId('trajectory-request-summary')).toBeNull()
    expect(screen.getByText(/No captured call matches this response/)).toBeVisible()
  })

  it('aborts the previous window, ignores late detail and never fetches a truncated guess', async () => {
    let finish!: (value: { call: TraceCallRecord }) => void
    getTraceCallsNear.mockResolvedValueOnce({ captured: true, calls: [agentCall] })
      .mockResolvedValueOnce({ captured: true, limited: true, calls: [call('guess', 1, 8)] })
    getTraceCall.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const view = render(<RawRequestTab sessionId="s1" row={identified} agentId="a" />)
    await waitFor(() => expect(getTraceCall).toHaveBeenCalledOnce())
    view.rerender(<RawRequestTab sessionId="s1" row={ROW} />)
    expect(getTraceCallsNear.mock.calls[0]![3].signal.aborted).toBe(true)
    await act(async () => { finish({ call: { ...agentCall, response } }) })
    expect(getTraceCall).toHaveBeenCalledOnce()
    expect(screen.queryByText('Selected reply')).toBeNull()
    expect(screen.getByText(/No captured call matches this response/)).toBeVisible()
  })

  it('waits for the fresh window on a quick return to a previously loaded row', async () => {
    let finish!: (value: TraceCallsNear) => void
    getTraceCallsNear.mockResolvedValueOnce({ captured: true, calls: [agentCall] })
      .mockImplementationOnce((_session, _from, _to, { signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    getTraceCall.mockResolvedValue({ call: { ...agentCall, response } })
    const first = <RawRequestTab sessionId="s1" row={identified} agentId="a" />
    const view = render(first)
    await screen.findByText('Selected reply')
    view.rerender(<RawRequestTab sessionId="s2" row={identified} agentId="a" />)
    await act(async () => { view.rerender(first) })
    expect(getTraceCallsNear.mock.calls[1]![3].signal.aborted).toBe(true)
    expect(screen.queryByText('Selected reply')).toBeNull()
    await act(async () => { finish({ captured: true, calls: [] }) })
    expect(screen.getByText(/No captured call matches this response/)).toBeVisible()
  })

  it('says the response was never captured and offers the switch right here', async () => {
    useSettingsStore.setState({ traceCapture: { enabled: false, storageDir: '/tmp' } })
    getTraceCallsNear.mockResolvedValue({ captured: false, calls: [] })
    render(<RawRequestTab sessionId="s1" row={ROW} />)
    expect(await screen.findByText(/recording was off when this response ran/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: /Record raw requests/ }))
    expect(setTraceCaptureEnabled).toHaveBeenCalledWith(true)
    expect(getTraceCall).not.toHaveBeenCalled()
  })

  it('distinguishes a capture with no matching call', async () => {
    getTraceCallsNear.mockResolvedValue({ captured: true, calls: [call('later', 30, 40)] })
    render(<RawRequestTab sessionId="s1" row={ROW} />)
    expect(await screen.findByText(/No captured call matches this response/)).toBeInTheDocument()
    // Capture is on, so there is nothing to switch.
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('reports a failed capture lookup instead of spinning', async () => {
    getTraceCallsNear.mockRejectedValue(new Error('capture unavailable'))
    render(<RawRequestTab sessionId="s1" row={ROW} />)
    expect(await screen.findByText(/capture unavailable/)).toBeInTheDocument()
  })
})
