import { act, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getLiveStatus = vi.hoisted(() => vi.fn())

vi.mock('../../api/sessions', () => ({
  sessionsApi: { getLiveStatus },
}))

import { LIVE_ACTIVITY_POLL_MS, useLiveSessionActivity } from './useLiveSessionActivity'
import { endConnection } from '../../api/connectionLifetime'
import { ApiError } from '../../api/client'

function Probe({ enabled = true }: { enabled?: boolean }) {
  const activity = useLiveSessionActivity(enabled)
  return <div data-testid="activity">{[...activity].map(([id, state]) => `${id}=${state}`).join(',')}</div>
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('useLiveSessionActivity', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    getLiveStatus.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('polls the server and follows its answer', async () => {
    getLiveStatus
      .mockResolvedValueOnce({ sessions: [{ id: 'a', activityState: 'running' }] })
      .mockResolvedValueOnce({ sessions: [{ id: 'a', activityState: 'waiting' }] })
    render(<Probe />)

    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('a=running')

    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS) })
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('a=waiting')
  })

  it('keeps the last answer when one poll fails', async () => {
    getLiveStatus
      .mockResolvedValueOnce({ sessions: [{ id: 'a', activityState: 'waiting' }] })
      .mockRejectedValueOnce(new Error('network'))
    render(<Probe />)
    await flush()

    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS) })
    await flush()

    expect(getLiveStatus).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('activity')).toHaveTextContent('a=waiting')
  })

  it.each([401, 403])('withdraws a wait immediately when authorization fails with %i', async status => {
    getLiveStatus.mockResolvedValueOnce({ sessions: [{ id: 'lead', activityState: 'waiting' }] })
      .mockRejectedValueOnce(new ApiError(status, null))
    render(<Probe />)
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('lead=waiting')
    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS) })
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
  })

  it('expires an unconfirmed wait when later polls never finish', async () => {
    getLiveStatus.mockResolvedValueOnce({ sessions: [{ id: 'lead', activityState: 'waiting' }] })
      .mockReturnValue(new Promise(() => {}))
    render(<Probe />)
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('lead=waiting')
    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS * 3) })
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
  })

  it('drops the old snapshot and in-flight response when a connection reuses a session ID', async () => {
    let finish!: (value: unknown) => void
    const waiting = { sessions: [{ id: 'lead', activityState: 'waiting' }] }
    getLiveStatus.mockResolvedValueOnce(waiting)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ sessions: [{ id: 'lead', activityState: 'running' }] })
    render(<Probe />)
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('lead=waiting')
    act(() => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS) })
    act(() => endConnection())
    expect(getLiveStatus.mock.calls[1]![0].aborted).toBe(true)
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
    await act(async () => { finish(waiting) })
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS) })
    expect(getLiveStatus).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('activity')).toHaveTextContent('lead=running')
  })

  it('clears the snapshot when disabled and waits for a fresh answer when re-enabled', async () => {
    getLiveStatus.mockResolvedValueOnce({ sessions: [{ id: 'a', activityState: 'waiting' }] })
      .mockResolvedValueOnce({ sessions: [{ id: 'a', activityState: 'running' }] })
    const { rerender } = render(<Probe />)
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('a=waiting')
    rerender(<Probe enabled={false} />)
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
    rerender(<Probe />)
    expect(screen.getByTestId('activity')).toBeEmptyDOMElement()
    await flush()
    expect(screen.getByTestId('activity')).toHaveTextContent('a=running')
  })

  it('does not poll while disabled', async () => {
    render(<Probe enabled={false} />)
    await act(async () => { vi.advanceTimersByTime(LIVE_ACTIVITY_POLL_MS * 3) })
    expect(getLiveStatus).not.toHaveBeenCalled()
  })
})
