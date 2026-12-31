import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { trajectoryApi } from '../../api/trajectory'
import * as phone from '../../lib/phoneWorkspace'
import { toolHasResult } from '../../lib/trajectory/viewModel'
import type { TrajectoryPage, TrajectoryRow, TrajectoryRowDetail } from '../../types/trajectory'
import { clearTrajectoryDataCache, useTrajectoryData } from './useTrajectoryData'
import { clearTrajectoryDetailCache, useRowDetail } from './useTrajectoryDetail'

vi.mock('../../api/trajectory', () => ({
  trajectoryApi: { getPage: vi.fn(), getRow: vi.fn() },
}))

const getPage = vi.mocked(trajectoryApi.getPage)
const getRow = vi.mocked(trajectoryApi.getRow)
const options = { sessionId: 'session', visible: true, running: false, activityKey: 0 }
const row: TrajectoryRow = {
  id: 'a:reply', kind: 'assistant', turn: 1, ts: '2026-10-04T10:01:00Z', preview: 'reply',
  requestId: 'round', loc: [[10, 50]],
}
const legacyCall: TrajectoryRow = {
  id: 't:shared', kind: 'tool', turn: 1, ts: row.ts, preview: 'Read', toolName: 'Read', toolUseId: 'shared',
  parentId: 'a:first', inputSummary: 'first', loc: [[10, 20]],
}
const legacyReceipt: TrajectoryRow = {
  id: 't:shared', kind: 'tool', turn: 1, ts: '', preview: '', toolUseId: 'shared',
  resultPreview: 'done', partial: true, loc: [[60, 70]],
}

function page(extra: Partial<TrajectoryPage> = {}): TrajectoryPage {
  return {
    rows: [row], historyComplete: true, olderCursor: null, tailToken: 'tail',
    turnBase: 0, omittedOversizedEntries: 0, ...extra,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('trajectory history readers', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    clearTrajectoryDataCache()
    clearTrajectoryDetailCache()
  })

  it('keeps a unique UUID-less call and its split receipt on the original detail route', async () => {
    getPage.mockResolvedValueOnce(page({ rows: [legacyReceipt], olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page({ rows: [legacyCall] }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
    await act(async () => { await view.result.current.loadOlder() })
    const rows = view.result.current.state.rows
    expect(rows.size).toBe(1)
    expect(rows.get('t:shared')).toMatchObject({
      parentId: 'a:first', inputSummary: 'first', resultPreview: 'done', loc: [[10, 20], [60, 70]],
    })
  })

  it('isolates old-server calls across pages and reads their distinct locators through the original id', async () => {
    const first: TrajectoryRow = { ...legacyCall, resultPreview: 'first result', loc: [[10, 20], [20, 30]] }
    const second: TrajectoryRow = {
      ...legacyCall, inputSummary: 'second', parentId: 'a:second', resultPreview: 'second result', loc: [[40, 50], [60, 70]],
    }
    getPage.mockResolvedValueOnce(page({ rows: [second], olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page({ rows: [first] }))
    getRow.mockImplementation(async (_, rowId, loc) => ({
      rowId, truncated: false, entries: [
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'shared', name: 'Read', input: loc[0]![0] }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'shared', content: 'done' }] } },
      ],
    }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
    await act(async () => { await view.result.current.loadOlder() })
    const rows = [...view.result.current.state.rows.values()]
    expect(rows).toHaveLength(2)
    for (const original of [first, second]) {
      const selected = rows.find(candidate => candidate.parentId === original.parentId)!
      expect(selected.loc).toEqual(original.loc)
      const detail = renderHook(() => useRowDetail(options.sessionId, undefined, selected))
      await waitFor(() => expect(detail.result.current.status).toBe('ready'))
      expect(getRow.mock.calls.at(-1)?.slice(0, 3)).toEqual([options.sessionId, 't:shared', original.loc])
      expect(detail.result.current.value?.entries[0]).toMatchObject({ message: { content: [{ input: original.loc[0]![0] }] } })
      detail.unmount()
    }
    expect(second.id).toBe('t:shared')
  })

  it('keeps an unowned receipt separate when earlier history reveals two outstanding launches', async () => {
    const second: TrajectoryRow = { ...legacyCall, loc: [[30, 40]], inputSummary: 'second', parentId: 'a:second' }
    getPage.mockResolvedValueOnce(page({ rows: [legacyReceipt], olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page({ rows: [second], olderCursor: 'oldest', historyComplete: false }))
      .mockResolvedValueOnce(page({ rows: [legacyCall] }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
    await act(async () => { await view.result.current.loadOlder() })
    await act(async () => { await view.result.current.loadOlder() })
    const rows = [...view.result.current.state.rows.values()]
    expect(rows).toHaveLength(3)
    expect(rows.filter(tool => tool.parentId).every(tool => tool.resultPreview === undefined)).toBe(true)
    expect(rows.find(tool => tool.partial)).toMatchObject({ resultPreview: 'done', loc: legacyReceipt.loc })
  })

  it('pairs sequential old launches exactly once across repeated polls', async () => {
    const firstResult: TrajectoryRow = { ...legacyReceipt, loc: [[20, 30]], resultPreview: 'first result' }
    const second: TrajectoryRow = { ...legacyCall, loc: [[30, 40]], inputSummary: 'second', parentId: 'a:second' }
    getPage.mockResolvedValueOnce(page({ rows: [legacyCall] }))
    const view = renderHook((running: boolean) => useTrajectoryData({ ...options, running }), { initialProps: true })
    await waitFor(() => expect(view.result.current.state.version).toBe(1))
    for (const piece of [firstResult, second, legacyReceipt, legacyCall, firstResult, second, legacyReceipt]) {
      getPage.mockResolvedValueOnce(page({ rows: [piece] }))
      await act(async () => { view.rerender(false) })
      view.rerender(true)
    }
    const rows = [...view.result.current.state.rows.values()]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ inputSummary: 'first', resultPreview: 'first result', loc: [[10, 20], [20, 30]] })
    expect(rows[1]).toMatchObject({ inputSummary: 'second', resultPreview: 'done', loc: [[30, 40], [60, 70]] })
  })

  it('rejects an old server row containing more than one same-number launch', async () => {
    getRow.mockResolvedValueOnce({
      rowId: legacyCall.id, truncated: false, entries: ['one', 'two'].map(uuid => ({
        type: 'assistant', uuid, message: { content: [{ type: 'tool_use', name: 'Read', id: 'shared' }] },
      })),
    })
    const view = renderHook(() => useRowDetail(options.sessionId, undefined, { ...legacyCall, loc: [[10, 20], [30, 40]] }))
    await waitFor(() => expect(view.result.current.status).toBe('error'))
    expect(view.result.current.value).toBeNull()
  })

  it.each([
    { sourceToolAssistantUUID: 'two' }, { agentId: 'other-worker' }, { parent_tool_use_id: 'other-parent' }, { isSidechain: true },
  ])('rejects a legacy detail with conflicting ownership %o even if its tool id matches', async owner => {
    getRow.mockResolvedValueOnce({
      rowId: legacyCall.id, truncated: false, entries: [
        { type: 'assistant', uuid: 'one', message: { content: [{ type: 'tool_use', name: 'Read', id: 'shared' }] } },
        { type: 'user', ...owner, message: { content: [{ type: 'tool_result', tool_use_id: 'shared', content: 'other result' }] } },
      ],
    })
    const view = renderHook(() => useRowDetail(options.sessionId, undefined, { ...legacyCall, loc: [[10, 20], [60, 70]] }))
    await waitFor(() => expect(view.result.current.status).toBe('error'))
    expect(view.result.current.value).toBeNull()
  })

  it('keeps the local summary cache separate and drops snapshots, tool arguments, results and host errors', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.projectRoot = '/repo'
    host.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    const local = { ...options, sessionId: '7bb3e036-fbf7-41b3-88c7-d2c3e7dd4572', phone: host }
    const usage = { input: 20, output: 5, cacheRead: 2, cacheWrite: 0, extra: 'private usage record' }
    const metrics = { requestId: 'round', durationMs: 640, preview: 'private request record' }
    getPage.mockResolvedValueOnce(page({
      rows: [{ ...row, usage }, {
        ...row, kind: 'tool', id: 't:1', toolName: 'Bash', preview: 'private command',
        inputSummary: 'private input', resultPreview: 'private result', resultTs: '',
      }],
      requestMetrics: [metrics],
      snapshots: [{ ...row, kind: 'system', preview: 'private prompt' }],
      olderCursor: 'older',
    })).mockRejectedValueOnce(new Error('private transcript path'))
      .mockRejectedValueOnce(new Error('private live error'))
    const view = renderHook((running: boolean) => useTrajectoryData({ ...local, running }), { initialProps: true })
    try {
      await waitFor(() => expect(view.result.current.state.version).toBe(1))
      await act(async () => { await view.result.current.loadOlder() })
      expect(view.result.current.state).toMatchObject({ error: null, olderError: 'trajectory.loadFailed' })
      await act(async () => { view.rerender(false) })
      expect(getPage.mock.calls[2]![1]).toMatchObject({ after: 'tail' })
      view.unmount()
      const cached = renderHook(() => useTrajectoryData({ ...local, visible: false }))
      const { rows, snapshots, error, olderError } = cached.result.current.state
      expect(snapshots).toEqual([])
      expect(error).toBe('trajectory.loadFailed')
      expect(olderError).toBe('trajectory.loadFailed')
      expect(JSON.stringify([Array.from(rows.values()), error, olderError])).not.toContain('private')
      expect(rows.get(row.id)).toMatchObject({ durationMs: 640, usage: { input: 20, output: 5, cacheRead: 2, cacheWrite: 0 } })
      expect(toolHasResult(rows.get('t:1')!)).toBe(true)
      const desktop = renderHook(() => useTrajectoryData({ ...options, sessionId: local.sessionId, visible: false }))
      expect(desktop.result.current.state.rows.size).toBe(0)
      cached.unmount()
      desktop.unmount()
    } finally {
      current.mockRestore()
      clearTrajectoryDataCache()
    }
  })

  it('never reuses a previous phone page or cursor for the same session on another computer', async () => {
    const sessionId = '7bb3e036-fbf7-41b3-88c7-d2c3e7dd4572'
    const first = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    first.connected = true
    next.connected = true
    first.projectRoot = '/repo'
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(first)
    getPage.mockResolvedValueOnce(page({ tailToken: 'previous-tail', olderCursor: 'previous-cursor' }))
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'new-tail' }))
    const view = renderHook(({ host, visible }) => useTrajectoryData({ ...options, sessionId, phone: host, visible }), {
      initialProps: { host: first, visible: true },
    })
    try {
      await waitFor(() => expect(view.result.current.state.tailToken).toBe('previous-tail'))
      current.mockReturnValue(next)
      view.rerender({ host: next, visible: false })
      expect(view.result.current.state.rows.size).toBe(0)
      expect(view.result.current.state.olderCursor).toBeNull()
      view.rerender({ host: next, visible: true })
      await waitFor(() => expect(view.result.current.state.tailToken).toBe('new-tail'))
      expect(getPage.mock.calls[1]![1]?.after).toBeUndefined()
      expect(getPage.mock.calls[1]![1]?.cursor).toBeUndefined()
    } finally {
      view.unmount()
      current.mockRestore()
      clearTrajectoryDataCache()
    }
  })

  it('keeps phone counters and pending durations intact when a page repeats its cursor', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    const older = { ...row, id: 'a:older', requestId: 'older' }
    getPage.mockResolvedValueOnce(page({
      olderCursor: 'before', historyComplete: false, requestMetrics: [{ requestId: 'older', durationMs: 170 }],
    })).mockResolvedValueOnce(page({
      olderCursor: 'before', historyComplete: false,
      rows: [{ ...row, id: 'a:wrong' }], requestMetrics: [{ requestId: 'older', durationMs: 470 }],
    })).mockResolvedValueOnce(page({ rows: [older], tailToken: '' }))
    const view = renderHook(() => useTrajectoryData({ ...options, phone: host }))
    try {
      await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
      await act(async () => { expect(await view.result.current.loadOlder()).toBe(false) })
      expect(view.result.current.state.olderError).not.toBeNull()
      expect([...view.result.current.state.rows.keys()]).toEqual([row.id])
      await act(async () => { expect(await view.result.current.loadOlder()).toBe(true) })
      expect(view.result.current.state.rows.get(older.id)?.durationMs).toBe(170)
      expect(view.result.current.state).toMatchObject({ olderCursor: null, olderError: null, tailToken: 'tail' })
      expect(getPage.mock.calls.map(([, request]) => request?.cursor)).toEqual([undefined, 'before', 'before'])
    } finally {
      view.unmount()
      current.mockRestore()
    }
  })

  it('retires the phone summary when a host switch aborts history before the next render', async () => {
    const first = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    first.connected = true
    next.connected = true
    next.remote = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(first)
    const history = deferred<void>()
    const live = deferred<TrajectoryPage>()
    getPage.mockResolvedValueOnce(page({ olderCursor: 'first-older', tailToken: 'first-tail' }))
      .mockImplementationOnce(async () => {
        await history.promise
        throw new DOMException('private host', 'AbortError')
      })
      .mockReturnValueOnce(live.promise)
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'next-tail' }))
    const sessionId = '7bb3e036-fbf7-41b3-88c7-d2c3e7dd4572'
    const view = renderHook(({ host, running }) => useTrajectoryData({ ...options, sessionId, phone: host, running }), {
      initialProps: { host: first, running: true },
    })
    try {
      await waitFor(() => expect(view.result.current.state.olderCursor).toBe('first-older'))
      act(() => { void view.result.current.loadOlder() })
      view.rerender({ host: first, running: false })
      expect(getPage.mock.calls[1]?.[1]).toMatchObject({ cursor: 'first-older' })
      expect(getPage.mock.calls[2]?.[1]).toMatchObject({ after: 'first-tail' })
      current.mockReturnValue(next)
      await act(async () => history.resolve())
      expect(view.result.current.state.rows.size).toBe(0)
      expect(view.result.current.state).toMatchObject({
        status: 'error', error: 'trajectory.loadFailed', olderCursor: null, tailToken: null, loadingOlder: false,
      })
      expect(getPage.mock.calls[2]?.[2]?.signal?.aborted).toBe(true)
      view.rerender({ host: next, running: false })
      await waitFor(() => expect(view.result.current.state.tailToken).toBe('next-tail'))
      await act(async () => live.resolve(page({ tailToken: 'too-late', olderCursor: 'stale' })))
      expect(getPage).toHaveBeenCalledTimes(4)
      expect(getPage.mock.calls[3]?.[1]?.cursor).toBeUndefined()
      expect(getPage.mock.calls[3]?.[1]?.after).toBeUndefined()
      expect(view.result.current.state.rows.size).toBe(0)
      expect(view.result.current.state).toMatchObject({ status: 'ready', olderCursor: null, tailToken: 'next-tail' })
    } finally {
      view.unmount()
      current.mockRestore()
    }
  })

  it('discards concurrent history on revoked access and refreshes a rewritten paired transcript from the tail', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    host.remote = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    const paired = { ...options, sessionId: '7bb3e036-fbf7-41b3-88c7-d2c3e7dd4572', phone: host }
    const oldPage = deferred<TrajectoryPage>()
    getPage.mockResolvedValueOnce(page({ olderCursor: 'before' }))
      .mockReturnValueOnce(oldPage.promise)
      .mockRejectedValueOnce(new ApiError(401, {}))
      .mockResolvedValueOnce(page({ tailToken: 'reauthorized' }))
      .mockRejectedValueOnce(new ApiError(409, {}))
      .mockResolvedValueOnce(page({ tailToken: 'rewritten', rows: [] }))
    const view = renderHook((running: boolean) => useTrajectoryData({ ...paired, running }), { initialProps: true })
    try {
      await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
      act(() => { void view.result.current.loadOlder() })
      await act(async () => { view.rerender(false) })
      expect(getPage.mock.calls[2]![1]).toMatchObject({ after: 'tail' })
      expect(getPage.mock.calls[1]![2]?.signal?.aborted).toBe(true)
      await act(async () => oldPage.resolve(page()))
      expect(view.result.current.state).toMatchObject({ status: 'error', olderCursor: null, tailToken: null })
      expect(view.result.current.state.rows.size).toBe(0)
      view.rerender(true)
      await act(async () => { view.rerender(false) })
      expect(getPage).toHaveBeenCalledTimes(3)
      await act(async () => { await view.result.current.reload() })
      view.rerender(true)
      await act(async () => { view.rerender(false) })
      expect(getPage.mock.calls[4]![1]).toMatchObject({ after: 'reauthorized' })
      expect(getPage.mock.calls[5]![1]?.after).toBeUndefined()
      expect(view.result.current.state.tailToken).toBe('rewritten')
      expect(view.result.current.state.rows.size).toBe(0)
    } finally {
      view.unmount()
      current.mockRestore()
      clearTrajectoryDataCache()
    }
  })

  it('clears a denied phone history page and starts from a fresh tail when the user reopens it', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    const paired = { ...options, phone: host }
    getPage.mockResolvedValueOnce(page({ olderCursor: 'before' }))
      .mockRejectedValueOnce(new ApiError(403, { error: 'private host path' }))
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'authorized' }))
    try {
      const first = renderHook(() => useTrajectoryData(paired))
      await waitFor(() => expect(first.result.current.state.olderCursor).toBe('before'))
      await act(async () => { await first.result.current.loadOlder() })
      expect(first.result.current.state).toMatchObject({
        status: 'error', error: 'trajectory.loadFailed', olderError: null, olderCursor: null, tailToken: null,
      })
      expect(first.result.current.state.rows.size).toBe(0)
      first.unmount()
      const reopened = renderHook(() => useTrajectoryData(paired))
      await waitFor(() => expect(reopened.result.current.state.tailToken).toBe('authorized'))
      expect(getPage).toHaveBeenCalledTimes(3)
      expect(getPage.mock.calls[2]![1]?.cursor).toBeUndefined()
      expect(getPage.mock.calls[2]![1]?.after).toBeUndefined()
    } finally {
      current.mockRestore()
    }
  })

  it('retries a failed phone rewind from the tail without appending to the obsolete transcript', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    host.remote = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    getPage.mockResolvedValueOnce(page({ olderCursor: 'obsolete' }))
      .mockRejectedValueOnce(new ApiError(409, { error: 'private conflict' }))
      .mockRejectedValueOnce(new Error('private read failure'))
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'rewritten' }))
    try {
      const view = renderHook(() => useTrajectoryData({ ...options, phone: host }))
      await waitFor(() => expect(view.result.current.state.olderCursor).toBe('obsolete'))
      await act(async () => { expect(await view.result.current.loadOlder()).toBe(false) })
      expect(view.result.current.state).toMatchObject({
        status: 'error', error: 'trajectory.loadFailed', olderError: 'trajectory.loadFailed', loadingOlder: false,
      })
      await act(async () => { expect(await view.result.current.loadOlder()).toBe(false) })
      expect(getPage).toHaveBeenCalledTimes(3)
      await act(async () => { await view.result.current.retry() })
      expect(getPage).toHaveBeenCalledTimes(4)
      expect(getPage.mock.calls[3]![1]?.after).toBeUndefined()
      expect(getPage.mock.calls[3]![1]?.cursor).toBeUndefined()
      expect(view.result.current.state).toMatchObject({ tailToken: 'rewritten', error: null, olderError: null })
      expect(view.result.current.state.rows.size).toBe(0)
    } finally {
      current.mockRestore()
    }
  })

  it('aborts a phone read in the background and ignores its reply after resuming', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    const pending = deferred<TrajectoryPage>()
    getPage.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page({ tailToken: 'resumed' }))
    const view = renderHook(() => useTrajectoryData({ ...options, phone: host }))
    try {
      act(() => { window.dispatchEvent(new Event('phone-background')) })
      expect(getPage.mock.calls[0]![2]?.signal?.aborted).toBe(true)
      expect(getPage).toHaveBeenCalledTimes(1)
      await act(async () => { window.dispatchEvent(new Event('phone-foreground')) })
      await act(async () => pending.resolve(page({ tailToken: 'obsolete' })))
      expect(getPage).toHaveBeenCalledTimes(2)
      expect(view.result.current.state.tailToken).toBe('resumed')
    } finally {
      view.unmount()
      current.mockRestore()
    }
  })

  it('coalesces concurrent reads and holds a late metric until its older response arrives', async () => {
    const initial = deferred<TrajectoryPage>()
    getPage.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(page())
    const first = renderHook(() => useTrajectoryData(options))
    const second = renderHook(() => useTrajectoryData(options))
    first.unmount()
    expect(getPage).toHaveBeenCalledTimes(1)
    expect(getPage.mock.calls[0]![2]?.signal?.aborted).toBe(false)
    await act(async () => initial.resolve(page({
      rows: [], olderCursor: 'before', requestMetrics: [{ requestId: 'round', ttftMs: 120 }],
    })))
    await act(async () => { await second.result.current.loadOlder() })
    expect(second.result.current.state.rows.get(row.id)?.ttftMs).toBe(120)
  })

  it('ignores a superseded tail even if its transport resolves after abort', async () => {
    const stale = deferred<TrajectoryPage>()
    getPage.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page({ tailToken: 'new' }))
    const view = renderHook(() => useTrajectoryData(options))
    await act(async () => { await view.result.current.reload() })
    await act(async () => stale.resolve(page({ tailToken: 'old' })))
    expect(view.result.current.state.tailToken).toBe('new')
  })

  it('starts a fresh generation for all subscribers when one view reloads a shared tail', async () => {
    const stale = deferred<TrajectoryPage>()
    getPage.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page({ tailToken: 'new' }))
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'next' }))
    const first = renderHook(() => useTrajectoryData(options))
    const second = renderHook(() => useTrajectoryData(options))
    act(() => { void first.result.current.reload() })
    expect(getPage).toHaveBeenCalledTimes(2)
    expect(getPage.mock.calls[0]![2]?.signal?.aborted).toBe(true)
    await act(async () => stale.resolve(page({ tailToken: 'old' })))
    expect(first.result.current.state.tailToken).toBe('new')
    expect(second.result.current.state.tailToken).toBe('new')
    first.unmount()
    second.unmount()
    const third = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(third.result.current.state.tailToken).toBe('next'))
    expect(getPage.mock.calls[2]![1]?.after).toBe('new')
  })

  it('blocks pagination against a replaced cursor until the new tail resolves', async () => {
    const fresh = deferred<TrajectoryPage>()
    getPage.mockResolvedValueOnce(page({ olderCursor: 'obsolete' })).mockReturnValueOnce(fresh.promise)
      .mockResolvedValueOnce(page({ rows: [{ ...row, id: 'a:old' }] }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('obsolete'))
    act(() => { void view.result.current.reload() })
    await act(async () => { expect(await view.result.current.loadOlder()).toBe(false) })
    expect(getPage).toHaveBeenCalledTimes(2)
    await act(async () => fresh.resolve(page({ rows: [] })))
    expect(view.result.current.state.rows.size).toBe(0)
  })

  it.each(['before', 'replacement'])('refreshes a stale page without silently retrying a rejected cursor returned as %s', async cursor => {
    const conflict = new ApiError(409, { error: 'History changed' })
    getPage.mockResolvedValueOnce(page({ olderCursor: 'before' }))
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce(page({ olderCursor: cursor, tailToken: 'fresh' }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
    await act(async () => { expect(await view.result.current.loadOlder()).toBe(false) })
    expect(view.result.current.state.tailToken).toBe('fresh')
    expect(view.result.current.state.olderCursor).toBe(cursor)
    expect(view.result.current.state.olderError).toBe(cursor === 'before' ? conflict.message : null)
  })

  it('cancels pagination on reload and cannot revive a removed row', async () => {
    const older = deferred<TrajectoryPage>()
    getPage.mockResolvedValueOnce(page({ olderCursor: 'before' })).mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page({ rows: [], tailToken: 'new' }))
    const view = renderHook(() => useTrajectoryData(options))
    await waitFor(() => expect(view.result.current.state.olderCursor).toBe('before'))
    act(() => { void view.result.current.loadOlder() })
    await act(async () => { await view.result.current.reload() })
    expect(getPage.mock.calls[1]![2]?.signal?.aborted).toBe(true)
    await act(async () => older.resolve(page()))
    expect(view.result.current.state.rows.size).toBe(0)
    expect(view.result.current.state.loadingOlder).toBe(false)
  })

  it('shares a row read until its last consumer leaves and rejects stale cache writes', async () => {
    const stale = deferred<TrajectoryRowDetail>()
    const fresh = { rowId: row.id, entries: [{ uuid: 'new' }], truncated: false }
    getRow.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(fresh)
    const show = () => renderHook(() => useRowDetail('session', 'worker', row))
    const first = show()
    const second = show()
    first.unmount()
    expect(getRow).toHaveBeenCalledTimes(1)
    expect(getRow.mock.calls[0]![4]?.signal?.aborted).toBe(false)
    second.unmount()
    expect(getRow.mock.calls[0]![4]?.signal?.aborted).toBe(true)
    const third = show()
    await waitFor(() => expect(third.result.current.value).toEqual(fresh))
    third.unmount()
    await act(async () => stale.resolve({ ...fresh, entries: [{ uuid: 'old' }] }))
    expect(show().result.current.value).toEqual(fresh)
    expect(getRow).toHaveBeenCalledTimes(2)
  })
})
