import { fireEvent, render, within } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { trajectoryApi } from '../../api/trajectory'
import TrajectoryView from '../../components/trajectory/TrajectoryView'
import { clearTrajectoryDataCache } from '../../components/trajectory/useTrajectoryData'
import { clearTrajectoryDetailCache } from '../../components/trajectory/useTrajectoryDetail'
import { useSettingsStore } from '../../stores/settingsStore'
import { mergeRows } from './mergeRows'
import { makeRow } from './trajectoryFixtures'

describe('merging tool calls', () => {
  const tool = { kind: 'tool' as const, id: 't:shared', toolUseId: 'shared' }
  const call = makeRow({ ...tool, toolName: 'Agent', parentId: 'a:first', inputPreview: 'first', loc: [[1, 10]] })
  const receipt = makeRow({ ...tool, partial: true, resultPreview: 'done', resultTs: '', ts: '', loc: [[40, 50]] })
  const first = 'T:' + '1'.repeat(64)
  const second = 'T:' + '2'.repeat(64)

  it('keeps legacy detail links, call timestamps and locators when an old server splits the result', () => {
    for (const [a, b] of [[call, receipt], [receipt, call]] as const) {
      const rows = mergeRows(mergeRows(new Map(), [a]), [b, a])
      expect(rows.size).toBe(1)
      expect(rows.get(tool.id)).toMatchObject({
        id: tool.id, inputPreview: 'first', resultPreview: 'done', ts: call.ts, loc: [[1, 10], [40, 50]],
      })
    }
  })

  it('matches a singleton to a scoped receipt in either order without mutating the cached row', () => {
    const single = { ...call, toolCallId: first }
    const grouped = [
      { ...receipt, id: second, toolCallId: second, resultPreview: 'other', loc: [[20, 30] as [number, number]] },
      { ...receipt, id: first, toolCallId: first },
    ]
    for (const [a, b] of [[[single], grouped], [grouped, [single]]] as const) {
      const current = mergeRows(new Map(), a)
      const rows = mergeRows(mergeRows(current, b), a)
      expect(current.size).toBe(a.length)
      expect(single.id).toBe(tool.id)
      expect(rows.size).toBe(2)
      expect(rows.get(first)).toMatchObject({
        inputPreview: 'first', resultPreview: 'done', ts: call.ts, loc: [[1, 10], [40, 50]],
      })
      expect(rows.get(second)?.inputPreview).toBeUndefined()
      expect(rows.get(second)?.resultPreview).toBe('other')
    }
  })

  it('prefers an explicit child over launch metadata regardless of delivery order', () => {
    const guessed = { ...call, toolCallId: first, agentId: 'guessed', agentIdFromMetadata: true }
    const actual = { ...receipt, toolCallId: first, agentId: 'actual' }
    for (const [a, b] of [[guessed, actual], [actual, guessed]] as const) {
      const row = mergeRows(mergeRows(new Map(), [a]), [b, a]).get(tool.id)
      expect(row?.agentId).toBe('actual')
      expect(row?.agentIdFromMetadata).toBeUndefined()
    }
  })

  it('withdraws a launch guess even after a legacy receipt pinned the original detail link', () => {
    const guessed = { ...call, toolCallId: first, agentId: 'guessed', agentIdFromMetadata: true }
    const paired = mergeRows(mergeRows(new Map(), [guessed]), [receipt])
    const rows = mergeRows(paired, [makeRow({ ...call, id: second, toolCallId: second, loc: [[60, 70]] })])
    expect(rows.get(tool.id)?.agentId).toBeUndefined()
    expect(rows.get(tool.id)?.resultPreview).toBe('done')
    expect(paired.get(tool.id)?.agentId).toBe('guessed')
  })

  it('uses the digest to distinguish otherwise identical summaries without locators', () => {
    const one = makeRow({ ...tool, toolCallId: first, loc: [] })
    const two = makeRow({ ...tool, toolCallId: second, loc: [] })
    const rows = mergeRows(mergeRows(new Map(), [one]), [two])
    expect([...rows.keys()]).toEqual([first, second])
  })

  it('opens both result tabs with their own detail id and byte ranges after loading history', async () => {
    const locale = useSettingsStore.getState().locale
    useSettingsStore.setState({ locale: 'en' })
    const page = { turnBase: 0, tailToken: 'tail', omittedOversizedEntries: 0 }
    const newer = makeRow({ ...call, toolCallId: second, inputSummary: 'newer', loc: [[51, 60], [61, 70]] })
    const older = makeRow({ ...call, toolCallId: first, inputSummary: 'older', loc: [[1, 10], [11, 20]] })
    const getPage = vi.spyOn(trajectoryApi, 'getPage')
      .mockResolvedValueOnce({ ...page, rows: [newer], olderCursor: 'before', historyComplete: false })
      .mockResolvedValueOnce({ ...page, rows: [older], olderCursor: null, historyComplete: true })
    const getRow = vi.spyOn(trajectoryApi, 'getRow').mockImplementation(async (_, rowId, loc) => {
      const match = [older, newer].find(row => row.toolCallId === rowId)
      if (!match || JSON.stringify(match.loc) !== JSON.stringify(loc)) throw new Error('Row mismatch')
      return { rowId, truncated: false, entries: [
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'shared', content: 'output ' + match.inputSummary }] } },
      ] }
    })
    const view = render(createElement(TrajectoryView, {
      sessionId: 'merge-tools', visible: true, running: false, activityKey: 0,
    }))
    try {
      fireEvent.click(await view.findByRole('button', { name: 'Load earlier records' }))
      for (const label of ['older', 'newer']) {
        fireEvent.click(await within(view.getByRole('listbox')).findByText(label))
        const detail = within(await view.findByTestId('trajectory-detail'))
        fireEvent.click(detail.getByRole('tab', { name: 'Result' }))
        expect(await detail.findByText('output ' + label)).toBeTruthy()
      }
    } finally {
      view.unmount()
      getPage.mockRestore()
      getRow.mockRestore()
      clearTrajectoryDataCache()
      clearTrajectoryDetailCache()
      useSettingsStore.setState({ locale })
    }
  })
})
