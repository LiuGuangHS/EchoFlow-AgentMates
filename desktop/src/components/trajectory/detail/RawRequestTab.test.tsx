import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
