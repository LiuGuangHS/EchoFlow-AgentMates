import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrajectoryPage, TrajectoryRow, TrajectoryRowDetail, TrajectorySnapshotBlob } from '../../types/trajectory'

const getPage = vi.fn<(sessionId: string, page?: { cursor?: string; after?: string; agentId?: string }) => Promise<TrajectoryPage>>()
const getRow = vi.fn<(sessionId: string, rowId: string) => Promise<TrajectoryRowDetail>>()
const getSnapshot = vi.fn<(sessionId: string, hash: string) => Promise<TrajectorySnapshotBlob>>()

vi.mock('../../api/trajectory', () => ({
  trajectoryApi: {
    getPage: (sessionId: string, page?: { cursor?: string; after?: string; agentId?: string }) => getPage(sessionId, page),
    getRow: (sessionId: string, rowId: string) => getRow(sessionId, rowId),
    getSnapshot: (sessionId: string, hash: string) => getSnapshot(sessionId, hash),
  },
}))

import TrajectoryView from './TrajectoryView'
import { TrajectoryLinkContext, ViewInTrajectoryButton } from './TrajectoryLinkContext'
import { findChatRenderIndex } from '../../lib/trajectory/chatTarget'
import { TrajectoryViewSwitch } from './TrajectoryViewSwitch'
import { useTeamPlanStore } from '../../stores/teamPlanStore'
import { endConnection } from '../../api/connectionLifetime'
import * as phone from '../../lib/phoneWorkspace'
import { clearTrajectoryDataCache } from './useTrajectoryData'
import { clearTrajectoryDetailCache } from './useTrajectoryDetail'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'

function at(seconds: number) {
  return new Date(Date.UTC(2026, 9, 4, 10, 0, 0) + seconds * 1000).toISOString()
}

let offset = 0
function row(partial: Partial<TrajectoryRow> & Pick<TrajectoryRow, 'id' | 'kind'>): TrajectoryRow {
  offset += 100
  return { turn: 1, ts: at(offset / 100), preview: '', loc: [[offset, offset + 50]], ...partial }
}

function page(rows: TrajectoryRow[], extra: Partial<TrajectoryPage> = {}): TrajectoryPage {
  return { rows, turnBase: 0, olderCursor: null, tailToken: 'tail-1', historyComplete: true, omittedOversizedEntries: 0, ...extra }
}

const SNAPSHOT = row({
  id: 's:main:0',
  kind: 'system',
  turn: null,
  // Written when the request is sent: after the prompt and its attachments, before the response.
  ts: at(2.5),
  loc: [],
  label: 'initial',
  preview: 'system prompt',
  snapshot: { scope: 'main', change: 'initial', sys: 'aaaaaaaaaaaaaaaa', tools: 'bbbbbbbbbbbbbbbb', toolCount: 2, sysChars: 1234 },
})

function baseRows() {
  offset = 0
  return [
    row({ id: 'u:p1', kind: 'user', preview: 'Build the console' }),
    row({ id: 'c:skills', kind: 'context', label: 'skill_listing', attachmentType: 'skill_listing', preview: '3 skills' }),
    row({ id: 'a:m1', kind: 'assistant', preview: 'Checking the project', usage: { input: 10, output: 20, cacheRead: 1000, cacheWrite: 0 }, model: 'claude-x' }),
    row({ id: 't:toolu_1', kind: 'tool', toolName: 'Bash', toolUseId: 'toolu_1', parentId: 'a:m1', inputPreview: '{"command":"ls -la"}', resultPreview: 'package.json', resultTs: at(9) }),
  ]
}

function renderView(props: Partial<{ visible: boolean; running: boolean; activityKey: number }> = {}) {
  return render(
    <TrajectoryView sessionId="session-1" visible={props.visible ?? true} running={props.running ?? false} activityKey={props.activityKey ?? 0} />,
  )
}

function reusedCall(label: string, start: number) {
  const parent = row({ id: 'a:' + label, kind: 'assistant', preview: label + ' reply', loc: [[start, start + 10]] })
  const toolCallId = 'T:' + (label === 'first' ? '1' : '2').repeat(64)
  const tool = row({
    id: toolCallId, kind: 'tool', toolUseId: 'shared', toolCallId, toolName: 'Read',
    inputSummary: label + ' file', parentId: parent.id, loc: [...parent.loc, [start + 10, start + 20]],
  })
  const call = {
    type: 'assistant', uuid: label, message: { content: [
      { type: 'tool_use', id: 'shared', name: 'Read', input: { file_path: label + ' file' } },
    ] },
  }
  const result = {
    type: 'user', uuid: label + '-receipt', sourceToolAssistantUUID: label,
    message: { content: [{ type: 'tool_result', tool_use_id: 'shared', content: label + ' output' }] },
  }
  return { parent, tool, call, result }
}

function renderChatCall(uuid: string) {
  return render(
    <TrajectoryLinkContext.Provider value={{ sessionId: 'session-1' }}>
      <ViewInTrajectoryButton toolUseId="shared" issuerUuid={uuid} />
    </TrajectoryLinkContext.Provider>,
  )
}

describe('TrajectoryView', () => {
  it('discards the previous host cursor and selection even if the same session id is reused twice', async () => {
    getPage.mockResolvedValueOnce(page(baseRows()))
      .mockResolvedValueOnce(page([row({ id: 'u:p1', kind: 'user', preview: 'Second host' })]))
      .mockResolvedValueOnce(page([row({ id: 'u:p1', kind: 'user', preview: 'Third host' })]))
    getRow.mockResolvedValue({ rowId: 'u:p1', truncated: false, entries: [] })
    renderView()
    fireEvent.click(await screen.findByText('Build the console'))
    await screen.findByTestId('trajectory-detail')
    for (const heading of ['Second host', 'Third host']) {
      await act(async () => endConnection())
      expect(getPage.mock.calls.at(-1)?.[1]?.after).toBeUndefined()
      expect(screen.queryByTestId('trajectory-detail')).not.toBeInTheDocument()
      expect(await screen.findByText(heading)).toBeInTheDocument()
      fireEvent.click(screen.getByText(heading))
      await screen.findByTestId('trajectory-detail')
    }
    expect(getRow).toHaveBeenCalledTimes(3)
  })

  beforeEach(() => {
    clearTrajectoryDataCache()
    clearTrajectoryDetailCache()
    getPage.mockReset()
    getRow.mockReset()
    getSnapshot.mockReset()
    useSettingsStore.setState({ locale: 'en' })
    useTrajectoryViewStore.setState({ modes: {}, opened: {}, nav: null })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fetches nothing while hidden', () => {
    getPage.mockResolvedValue(page(baseRows()))
    renderView({ visible: false })
    expect(getPage).not.toHaveBeenCalled()
  })

  it('marks a pending plan on the phone chat tab while the trajectory is active', () => {
    const sessionId = 'session-1'
    const previous = useTeamPlanStore.getState().bySession
    useTeamPlanStore.setState({ bySession: {
      [sessionId]: {
        loading: false, busy: false, error: null, conflict: false,
        plan: {
          schemaVersion: 1, planId: 'plan', sessionId, teamName: 'team', incarnationId: 'run',
          revision: 1, state: 'review_pending', workDir: '/fixture', createdAt: 1, updatedAt: 1,
          leaderRuntime: { providerId: 'fixture', modelId: 'leader' }, tasks: [], members: [],
        },
      },
    } })
    const view = render(<TrajectoryViewSwitch sessionId={sessionId} phone />)
    try {
      const pending = () => screen.queryByRole('img', { name: 'Waiting for your approval' })
      expect(pending()).toBeNull()
      fireEvent.click(screen.getByRole('tab', { name: 'Trajectory' }))
      expect(pending()).toBeVisible()
      expect(screen.getByRole('tablist')).toHaveClass('[&>button]:min-h-11', '[&>button]:min-w-11')
      fireEvent.click(screen.getByRole('tab', { name: /Chat/ }))
      expect(pending()).toBeNull()
    } finally {
      view.unmount()
      useTeamPlanStore.setState({ bySession: previous })
    }
  })

  it('retries the same history cursor from a snapshot-only phone page and keeps the touch ledger summary-only', async () => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    getPage.mockResolvedValueOnce(page([], { snapshots: [SNAPSHOT], olderCursor: 'before' }))
      .mockRejectedValueOnce(new Error('private host path'))
      .mockResolvedValueOnce(page(baseRows(), { snapshots: [SNAPSHOT], tailToken: '' }))
    try {
      useTrajectoryViewStore.getState().revealInTrajectory('session-1', 'a:m1')
      render(<TrajectoryView sessionId="session-1" phone={host} visible running={false} activityKey={0} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Load earlier records' }))
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent("Load earlier records · Couldn't load the trajectory")
      expect(alert).not.toHaveTextContent(/private|trajectory\.loadFailed/)
      expect(screen.queryByRole('button', { name: 'Load earlier records' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      const list = await screen.findByRole('list', { name: 'Trajectory' })
      expect(getPage.mock.calls.map(([, request]) => request?.cursor)).toEqual([undefined, 'before', 'before'])
      expect(screen.queryByRole('alert')).toBeNull()
      const view = screen.getByTestId('trajectory-view')
      expect(view).toHaveClass('[&_button]:min-h-11', '[&_button]:min-w-11')
      expect(screen.getByTestId('trajectory-totals')).toHaveClass('block')
      expect(screen.getByTestId('trajectory-totals')).not.toHaveClass('truncate')
      expect(await screen.findByTestId('trajectory-turn-bar')).toHaveClass('flex-wrap')
      expect(within(list).getAllByRole('listitem')[0]!.parentElement).toHaveStyle({ height: '44px' })
      expect(view).not.toHaveTextContent(/Build the console|Checking the project|package\.json|system prompt/i)
      expect(screen.queryByRole('searchbox')).toBeNull()
      expect(screen.queryByRole('button', { name: 'By duration' })).toBeNull()
      fireEvent.click(within(list).getByText('Bash'))
      fireEvent.keyDown(list, { key: 'End' })
      expect(screen.queryByTestId('trajectory-detail')).toBeNull()
      expect(getRow).not.toHaveBeenCalled()
      expect(getSnapshot).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Hide tools' }))
      expect(within(list).queryByText('Bash')).toBeNull()
    } finally {
      current.mockRestore()
    }
  })

  it('waits for an explicit retry of the initial page before completing a chat jump', async () => {
    getPage.mockRejectedValueOnce(new Error('Session unavailable')).mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({ rowId: 'u:p1', truncated: false, entries: [] })
    useTrajectoryViewStore.getState().revealInTrajectory('session-1', 'u:p1')
    const view = renderView({ running: true })
    expect(await screen.findByRole('alert')).toHaveTextContent('Session unavailable')
    view.rerender(<TrajectoryView sessionId="session-1" visible running={false} activityKey={0} />)
    expect(getPage).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('option', { selected: true })).toHaveAttribute('data-row-id', 'u:p1')
    expect(getPage).toHaveBeenCalledTimes(2)
  })

  it('shows snapshot availability only after a response and offers access to earlier prompts', async () => {
    const rows = baseRows()
    getPage.mockResolvedValueOnce(page(rows.slice(0, 1)))
    const first = renderView({ running: true })
    await screen.findByText('Build the console')
    expect(screen.queryByTestId('trajectory-no-snapshots')).not.toBeInTheDocument()
    first.unmount()
    clearTrajectoryDataCache()
    getPage.mockResolvedValueOnce(page(rows, { snapshots: [{ ...SNAPSHOT, ts: at(-100) }], olderCursor: 'old' }))
    getPage.mockResolvedValueOnce(page([row({ id: 'u:old', kind: 'user', ts: at(-101) })]))
    renderView()
    const notice = await screen.findByTestId('trajectory-no-snapshots')
    fireEvent.click(within(notice).getByRole('button', { name: 'Load earlier records' }))
    await screen.findByText('Initial system prompt')
    expect(screen.queryByTestId('trajectory-no-snapshots')).not.toBeInTheDocument()
  })

  it('lets a subagent inspect the exchange for its own assistant response', async () => {
    const rows = baseRows()
    rows[3] = { ...rows[3]!, toolName: 'Agent', agentId: 'worker' }
    getPage.mockImplementation(async (_sessionId, options) => options?.agentId
      ? page([row({ id: 'a:reply', kind: 'assistant', preview: 'Worker reply' })])
      : page(rows))
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView()
    fireEvent.click(await screen.findByText('Agent'))
    fireEvent.click(await screen.findByRole('button', { name: 'View subagent trajectory' }))
    fireEvent.click(await screen.findByText('Worker reply'))
    expect(await screen.findByTestId('trajectory-no-snapshots')).toHaveTextContent(/subagent/i)
    expect(screen.getByRole('tab', { name: 'Raw request' })).toBeInTheDocument()
  })

  it('renders every row kind as one ledger line, with the snapshot placed before the response', async () => {
    getPage.mockResolvedValue(page(baseRows(), { snapshots: [SNAPSHOT] }))
    renderView()
    const table = await screen.findByRole('listbox', { name: 'Trajectory' })
    const options = within(table).getAllByRole('option')
    expect(options.map((option) => option.dataset.rowId)).toEqual(['u:p1', 'c:skills', 's:main:0', 'a:m1', 't:toolu_1'])
    expect(within(options[1]!).getByText('Skill list')).toBeInTheDocument()
    expect(within(options[2]!).getByText('Initial system prompt')).toBeInTheDocument()
    expect(within(options[4]!).getByText('Bash')).toBeInTheDocument()
    expect(within(options[4]!).getByText('package.json')).toBeInTheDocument()
    expect(within(table).getByText('Turn 1')).toBeInTheDocument()
    // The table reports its visible range in an effect after mounting, so the
    // sticky bar can arrive after the listbox. Wait for that specific boundary.
    const turnBar = await screen.findByTestId('trajectory-turn-bar')
    expect(within(turnBar).getByText('Turn 1')).toBeInTheDocument()
    expect(screen.getByTestId('trajectory-totals').textContent).toContain('1 turns · 1 steps · 1 tool calls')
  })

  it('opens a tool row in the detail panel with its input and result tabs', async () => {
    getPage.mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({
      rowId: 't:toolu_1',
      truncated: false,
      entries: [
        { type: 'assistant', uuid: 'e1', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls -la' } }] } },
        { type: 'user', uuid: 'e2', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'package.json\nsrc', is_error: false }] } },
      ],
    })
    renderView()
    fireEvent.click(await screen.findByText('package.json'))
    const panel = await screen.findByTestId('trajectory-detail')
    expect(within(panel).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Overview', 'Input', 'Result', 'Raw'])
    fireEvent.click(within(panel).getByRole('tab', { name: 'Result' }))
    expect(await within(panel).findByText(/package\.json\s+src/)).toBeInTheDocument()
    expect(getRow).toHaveBeenCalledWith('session-1', 't:toolu_1')
  })

  it('shows the system prompt and tool catalog of a snapshot row', async () => {
    getPage.mockResolvedValue(page(baseRows(), { snapshots: [SNAPSHOT] }))
    getSnapshot.mockImplementation(async (_sessionId, hash) => hash === 'aaaaaaaaaaaaaaaa'
      ? { hash, kind: 'sys', text: 'You are Claude Code.' }
      : { hash, kind: 'tools', json: [{ name: 'Bash', description: 'Run shell' }, { name: 'Read', description: 'Read files' }] })
    renderView()
    fireEvent.click(await screen.findByText('Initial system prompt'))
    const panel = await screen.findByTestId('trajectory-detail')
    expect(await within(panel).findByText('You are Claude Code.')).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('tab', { name: 'Tools' }))
    expect(await within(panel).findByText('Read')).toBeInTheDocument()
  })

  it('diffs an updated system prompt against the previous snapshot', async () => {
    const updated = { ...SNAPSHOT, id: 's:main:1', ts: at(6), snapshot: { scope: 'main', change: 'system' as const, sys: 'cccccccccccccccc', tools: 'bbbbbbbbbbbbbbbb', prevSys: 'aaaaaaaaaaaaaaaa', prevTools: 'bbbbbbbbbbbbbbbb' } }
    getPage.mockResolvedValue(page(baseRows(), { snapshots: [SNAPSHOT, updated] }))
    getSnapshot.mockImplementation(async (_sessionId, hash) => (
      hash === 'aaaaaaaaaaaaaaaa' ? { hash, kind: 'sys', text: 'line one\nold rule' }
        : hash === 'cccccccccccccccc' ? { hash, kind: 'sys', text: 'line one\nnew rule' }
          : { hash, kind: 'tools', json: [] }
    ))
    renderView()
    fireEvent.click(await screen.findByText('System prompt updated'))
    const panel = await screen.findByTestId('trajectory-detail')
    fireEvent.click(within(panel).getByRole('tab', { name: 'Diff' }))
    const diff = await within(panel).findByTestId('trajectory-diff')
    expect(diff.querySelector('[data-diff="remove"]')?.textContent).toContain('old rule')
    expect(diff.querySelector('[data-diff="add"]')?.textContent).toContain('new rule')
  })

  it('folds a turn from its gutter label and hides tool rows from the toolbar', async () => {
    const rows = baseRows()
    rows[3] = { ...rows[3]!, isError: true }
    getPage.mockResolvedValue(page(rows))
    renderView()
    await screen.findByText('Build the console')
    const toggle = screen.getByRole('button', { name: /Hide tools/ })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(screen.queryByText('package.json')).not.toBeInTheDocument())
    // The response still says what it ran, and that it failed.
    const response = screen.getByText('Checking the project').closest('[role=option]') as HTMLElement
    expect(within(response).getByText('Bash')).toBeInTheDocument()
    expect(within(response).getByText('1 failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Turn 1' }))
    await waitFor(() => expect(screen.queryByText('Checking the project')).not.toBeInTheDocument())
    // Context, response and the (already hidden) tool call all fold under the prompt.
    expect(screen.getByText('3 more rows')).toBeInTheDocument()
  })

  it('selects the tool row a chat card asked to reveal', async () => {
    getPage.mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView()
    await screen.findByText('Build the console')
    act(() => useTrajectoryViewStore.getState().revealInTrajectory('session-1', 't:toolu_1'))
    await waitFor(() => expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('t:toolu_1'))
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
  })

  it('jumps from a response to its own reused tool and sends only the issuing UUID back to chat', async () => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    getPage.mockResolvedValue(page([first.parent, first.tool, second.parent, second.tool]))
    getRow.mockImplementation(async (_, rowId) => ({
      rowId, truncated: false, entries: rowId === second.parent.id ? [second.call] : [second.call, second.result],
    }))
    renderView()
    fireEvent.click(await screen.findByText('second reply'))
    const panel = within(await screen.findByTestId('trajectory-detail'))
    fireEvent.click(panel.getByRole('tab', { name: 'Preview' }))
    fireEvent.click(await panel.findByRole('button', { name: 'Read' }))
    expect(screen.getByRole('option', { selected: true })).toHaveAttribute('data-row-id', second.tool.id)
    await panel.findByText('second output')
    fireEvent.click(panel.getByRole('button', { name: 'Locate in chat' }))
    const nav = useTrajectoryViewStore.getState().nav
    if (nav?.to !== 'chat') throw new Error('Missing chat navigation')
    expect(nav.target).toEqual({ toolUseId: 'shared', uuids: ['second'] })
    expect(findChatRenderIndex(['first', 'second'].map(uuid => ({
      kind: 'tool_group', id: uuid, toolCalls: [{ id: uuid + '-block-0', toolUseId: 'shared' }],
    })), nav.target)).toBe(1)
  })

  it('keeps looking past a different call on the first page when a restored chat card opens the ledger', async () => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    getPage.mockResolvedValueOnce(page([second.parent, { ...second.tool, id: 't:shared' }], { olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page([first.parent, { ...first.tool, id: 't:shared' }]))
    getRow.mockImplementation(async (_, rowId) => {
      const owner = rowId === first.tool.id ? first : second
      return { rowId, truncated: false, entries: [owner.call, owner.result] }
    })
    const chat = renderChatCall('first')
    fireEvent.click(screen.getByRole('button', { name: 'View in trajectory' }))
    chat.unmount()
    renderView()
    expect(await screen.findByRole('option', { selected: true })).toHaveAttribute('data-row-id', first.tool.id)
    expect(getPage.mock.calls.map(([, request]) => request?.cursor)).toEqual([undefined, 'before'])
    expect(await screen.findByText('first output')).toBeInTheDocument()
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
  })

  it('loads the launch behind a receipt-only first page before selecting the scoped row', async () => {
    const { parent, tool, call, result } = reusedCall('first', 10)
    const receipt = row({
      id: tool.id, kind: 'tool', toolCallId: tool.toolCallId, toolUseId: 'shared',
      resultPreview: 'first output', partial: true, loc: [tool.loc[1]!],
    })
    getPage.mockResolvedValueOnce(page([receipt], { olderCursor: 'launch', historyComplete: false }))
      .mockResolvedValueOnce(page([parent, { ...tool, loc: parent.loc }]))
    getRow.mockResolvedValue({ rowId: tool.id, entries: [call, result], truncated: false })
    renderChatCall('first')
    fireEvent.click(screen.getByRole('button', { name: 'View in trajectory' }))
    renderView()
    expect(await screen.findByRole('option', { selected: true })).toHaveAttribute('data-row-id', tool.id)
    expect(getPage.mock.calls.map(([, request]) => request?.cursor)).toEqual([undefined, 'launch'])
    expect(getRow).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-detail')).toHaveTextContent('first output')
  })

  it.each(['first', undefined])('requires exactly one matching launch for an issuer, received %s twice', async uuid => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    getPage.mockResolvedValue(page([first.parent, first.tool, second.parent, second.tool]))
    getRow.mockImplementation(async (_, rowId) => ({ rowId, entries: [{ ...first.call, uuid }], truncated: false }))
    renderChatCall('first')
    fireEvent.click(screen.getByRole('button', { name: 'View in trajectory' }))
    renderView()
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    expect(getRow).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('option', { selected: true })).toBeNull()
    expect(screen.queryByTestId('trajectory-detail')).toBeNull()
  })

  it('uses the issuing record for repeated tool numbers within one multi-record response', async () => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    const parent = { ...first.parent, loc: [...first.parent.loc, ...second.parent.loc] }
    getPage.mockResolvedValue(page([parent, first.tool, { ...second.tool, parentId: parent.id }]))
    getRow.mockImplementation(async (_, rowId) => ({
      rowId, truncated: false, entries: rowId === parent.id ? [first.call, second.call] : [second.call, second.result],
    }))
    renderView()
    fireEvent.click(await screen.findByText('first reply'))
    const panel = within(await screen.findByTestId('trajectory-detail'))
    fireEvent.click(panel.getByRole('tab', { name: 'Preview' }))
    const links = await panel.findAllByRole('button', { name: 'Read' })
    fireEvent.click(links[1]!)
    expect(screen.getByRole('option', { selected: true })).toHaveAttribute('data-row-id', second.tool.id)
    expect(await panel.findByText('second output')).toBeInTheDocument()
  })

  it('keeps the selected call when a previously unique id is scoped by an older page', async () => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    getPage.mockResolvedValueOnce(page([second.parent, { ...second.tool, id: 't:shared' }], { olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page([first.parent, { ...first.tool, id: 't:shared' }]))
    getRow.mockImplementation(async (_, rowId) => ({ rowId, entries: [second.call, second.result], truncated: false }))
    renderView()
    fireEvent.click(await screen.findByText('second file'))
    await screen.findByText('second output')
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier records' }))
    await screen.findByText('first reply')
    expect(screen.getByRole('option', { selected: true })).toHaveAttribute('data-row-id', second.tool.id)
    expect(await screen.findByText('second output')).toBeInTheDocument()
  })

  it('does not expose a mismatched legacy receipt or offer its chat link', async () => {
    const first = reusedCall('first', 10)
    const second = reusedCall('second', 100)
    const mixed = { ...first.tool, id: 't:shared', toolCallId: undefined, resultPreview: 'second output' }
    getPage.mockResolvedValue(page([first.parent, mixed]))
    getRow.mockResolvedValue({ rowId: mixed.id, entries: [first.call, second.result], truncated: false })
    renderView()
    fireEvent.click(await screen.findByText('first file'))
    const panel = within(await screen.findByTestId('trajectory-detail'))
    await panel.findByText('Not available in this record')
    expect(panel.queryByText('second output')).toBeNull()
    expect(panel.queryByRole('button', { name: 'Locate in chat' })).toBeNull()
    fireEvent.click(panel.getByRole('tab', { name: 'Raw' }))
    expect(panel.queryByText(/second output/)).toBeNull()
  })

  it.each(['session', 'host'])('discards an unfinished tool jump on a %s switch', async change => {
    const first = reusedCall('first', 10)
    let finish!: (detail: TrajectoryRowDetail) => void
    const pending = new Promise<TrajectoryRowDetail>(resolve => { finish = resolve })
    getPage.mockResolvedValueOnce(page([first.parent, first.tool]))
      .mockResolvedValueOnce(page([row({ id: 'u:other', kind: 'user', preview: 'Other source' })]))
    getRow.mockReturnValueOnce(pending)
    const chat = renderChatCall('first')
    fireEvent.click(screen.getByRole('button', { name: 'View in trajectory' }))
    chat.unmount()
    const view = renderView()
    await waitFor(() => expect(getRow).toHaveBeenCalledTimes(1))
    if (change === 'host') await act(async () => endConnection())
    else view.rerender(<TrajectoryView sessionId="session-2" visible running={false} activityKey={0} />)
    await screen.findByText('Other source')
    await act(async () => finish({ rowId: first.tool.id, truncated: false, entries: [first.call] }))
    expect(screen.queryByTestId('trajectory-detail')).toBeNull()
    expect(screen.queryByRole('option', { selected: true })).toBeNull()
    expect(getPage).toHaveBeenCalledTimes(2)
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
  })

  it('pauses a chat jump at a failed cursor across live appends and resumes only on retry', async () => {
    const initial = baseRows()
    const previous = row({ id: 'u:previous', kind: 'user', preview: 'Earlier prompt', ts: at(-10) })
    const target = row({ id: 't:missing', kind: 'tool', toolName: 'Read', ts: at(-20) })
    const appended = row({ id: 'u:latest', kind: 'user', preview: 'Latest prompt', ts: at(30) })
    let recovered = false
    getPage.mockImplementation(async (_sessionId, request) => {
      if (request?.after) return page([appended], { tailToken: 'tail-2' })
      if (request?.cursor === 'first') return page([previous], { olderCursor: 'second', historyComplete: false, tailToken: '' })
      if (request?.cursor === 'second') {
        if (!recovered) throw new Error('History unavailable')
        return page([target], { tailToken: '' })
      }
      return page(initial, { olderCursor: 'first', historyComplete: false })
    })
    getRow.mockResolvedValue({ rowId: target.id, truncated: false, entries: [] })
    const view = renderView({ running: true })
    const table = await screen.findByRole('listbox')
    await act(async () => useTrajectoryViewStore.getState().revealInTrajectory('session-1', target.id))
    const cursors = () => getPage.mock.calls.map(([, request]) => request?.cursor).filter(Boolean)
    expect(cursors()).toEqual(['first', 'second'])
    expect(screen.getByRole('alert')).toHaveTextContent('History unavailable')
    view.rerender(<TrajectoryView sessionId="session-1" visible running={false} activityKey={0} />)
    await within(table).findByText('Latest prompt')
    expect(within(table).getByText('Earlier prompt')).toBeInTheDocument()
    expect(within(table).getByText('Build the console')).toBeInTheDocument()
    expect(cursors()).toEqual(['first', 'second'])
    recovered = true
    fireEvent.click(screen.getByRole('button', { name: 'Retry', description: /History unavailable/ }))
    expect(await within(table).findByRole('option', { selected: true })).toHaveAttribute('data-row-id', target.id)
    expect(cursors()).toEqual(['first', 'second', 'second'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
  })

  it('stops a jump when a history page repeats its cursor without making progress', async () => {
    getPage.mockResolvedValueOnce(page(baseRows(), { olderCursor: 'stuck', historyComplete: false }))
      .mockResolvedValue(page([], { olderCursor: 'stuck', historyComplete: false, tailToken: '' }))
    getRow.mockResolvedValue({ rowId: 'u:p1', truncated: false, entries: [] })
    renderView()
    await screen.findByText('Build the console')
    await act(async () => useTrajectoryViewStore.getState().revealInTrajectory('session-1', 'u:missing'))
    expect(getPage).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert')).toHaveTextContent('Load earlier records')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    fireEvent.click(screen.getByText('Build the console'))
    await screen.findByTestId('trajectory-detail')
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
    expect(screen.getByRole('option', { selected: true })).toHaveAttribute('data-row-id', 'u:p1')
  })

  it('asks the chat to scroll to the tool call from "Locate in chat"', async () => {
    getPage.mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView()
    fireEvent.click(await screen.findByText('package.json'))
    fireEvent.click(await screen.findByRole('button', { name: 'Locate in chat' }))
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toMatchObject({
      to: 'chat',
      sessionId: 'session-1',
      target: { toolUseId: 'toolu_1' },
    }))
    expect(useTrajectoryViewStore.getState().modes['session-1']).toBe('chat')
  })

  it('appends only new records while a turn runs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getPage.mockResolvedValueOnce(page(baseRows()))
    const appended = row({ id: 'a:m2', kind: 'assistant', preview: 'All dependencies installed' })
    getPage.mockResolvedValueOnce(page([appended], { tailToken: 'tail-2' }))
    const view = renderView({ running: true, activityKey: 1 })
    await screen.findByText('Build the console')
    view.rerender(<TrajectoryView sessionId="session-1" visible running activityKey={2} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    expect(getPage).toHaveBeenLastCalledWith('session-1', expect.objectContaining({ after: 'tail-1' }))
    expect(await screen.findByText('All dependencies installed')).toBeInTheDocument()
  })

  it('retries a failed append from its live token and keeps previously loaded history', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getPage.mockResolvedValueOnce(page(baseRows(), { olderCursor: 'before', historyComplete: false }))
      .mockResolvedValueOnce(page([row({ id: 'u:old', kind: 'user', preview: 'Past turn', ts: at(-10) })], { tailToken: '' }))
      .mockRejectedValueOnce(new Error('Live update failed'))
      .mockResolvedValueOnce(page([row({ id: 'u:new', kind: 'user', preview: 'New turn' })]))
    renderView({ running: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Load earlier records' }))
    await screen.findByText('Past turn')
    await act(async () => { await vi.advanceTimersByTimeAsync(8100) })
    expect(getPage).toHaveBeenCalledTimes(3)
    expect(screen.getByRole('alert')).toHaveTextContent('Live update failed')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('New turn')
    expect(getPage).toHaveBeenLastCalledWith('session-1', expect.objectContaining({ after: 'tail-1' }))
    expect(screen.getByText('Past turn')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('polls the selected worker transcript while a turn runs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const rows = baseRows()
    rows[3] = { ...rows[3]!, toolName: 'Agent', agentId: 'worker', inputPreview: 'Worker' }
    getPage.mockImplementation(async (_sessionId, request) => {
      if (!request?.agentId) return page(rows)
      if (request.after) return page([row({ id: 'a:child', kind: 'assistant', preview: 'Live response' })])
      return page([row({ id: 'u:sub', kind: 'user', preview: 'Subagent prompt' })], { tailToken: 'worker-start' })
    })
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView({ running: true })
    fireEvent.click(await screen.findByText('Agent'))
    fireEvent.click(await screen.findByRole('button', { name: 'View subagent trajectory' }))
    await screen.findByText('Subagent prompt')
    await act(async () => { await vi.advanceTimersByTimeAsync(4100) })
    expect(getPage).toHaveBeenLastCalledWith('session-1', { agentId: 'worker', after: 'worker-start' })
    expect(await screen.findByText('Live response')).toBeInTheDocument()
  })

  it('switches to a subagent trajectory and back', async () => {
    const rows = baseRows()
    rows[3] = { ...rows[3]!, toolName: 'Agent', agentId: 'abc123', inputPreview: 'Explore the repo' }
    getPage.mockImplementation(async (_sessionId, request) => request?.agentId
      ? page([row({ id: 'u:sub', kind: 'user', preview: 'Subagent prompt' })])
      : page(rows))
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView()
    fireEvent.click(await screen.findByText('Agent'))
    fireEvent.click(await screen.findByRole('button', { name: 'View subagent trajectory' }))
    expect(await screen.findByText('Subagent prompt')).toBeInTheDocument()
    expect(getPage).toHaveBeenLastCalledWith('session-1', expect.objectContaining({ agentId: 'abc123' }))
    fireEvent.click(screen.getByRole('button', { name: 'Main session' }))
    expect(await screen.findByText('Build the console')).toBeInTheDocument()
    // The row that opened the subagent is selected again.
    await waitFor(() => expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('t:toolu_1'))
  })

  it('restores the main session owner after opening a nested worker', async () => {
    const rows = baseRows()
    rows[3] = { ...rows[3]!, toolName: 'Agent', agentId: 'parent', inputPreview: 'Explore' }
    const nested = row({ id: 't:nested', kind: 'tool', toolName: 'Agent', agentId: 'child', inputPreview: 'Inspect' })
    getPage.mockImplementation(async (_sessionId, request) => {
      if (request?.agentId === 'parent') return page([nested])
      if (request?.agentId === 'child') return page([row({ id: 'u:c', kind: 'user', preview: 'Child prompt' })])
      return page(rows)
    })
    getRow.mockResolvedValue({ rowId: 't:toolu_1', truncated: false, entries: [] })
    renderView()
    for (const id of ['t:toolu_1', 't:nested']) {
      await waitFor(() => expect(screen.getAllByRole('option').some(item => item.dataset.rowId === id)).toBe(true))
      fireEvent.click(screen.getAllByRole('option').find(item => item.dataset.rowId === id)!)
      fireEvent.click(await screen.findByRole('button', { name: 'View subagent trajectory' }))
    }
    await screen.findByText('Child prompt')
    fireEvent.click(screen.getByRole('button', { name: 'Main session' }))
    await screen.findByText('Build the console')
    await waitFor(() => expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('t:toolu_1'))
  })

  it('keeps the search and its match count accessible when the toolbar wraps in a narrow pane', async () => {
    getPage.mockResolvedValue(page(baseRows(), { olderCursor: 'older-1' }))
    renderView()
    await screen.findByText('Build the console')
    const search = screen.getByRole('searchbox', { name: 'Search trajectory' })
    fireEvent.change(search, { target: { value: 'ls -la' } })
    await waitFor(() => expect(screen.getByTestId('trajectory-totals')).toHaveTextContent('1 matches'))
    expect(search).toHaveAccessibleDescription('1 matches')
    expect(screen.getByTestId('trajectory-totals')).not.toHaveClass('hidden')
    expect(search.closest('.flex-wrap')).toContainElement(screen.getByRole('button', { name: 'By duration' }))
    fireEvent.change(search, { target: { value: 'nothing-like-this' } })
    expect(await screen.findByText('No matching records')).toBeInTheDocument()
    expect(search).toHaveAccessibleDescription('0 matches')
    // Older history is unloaded, so the empty state offers to load it.
    expect(screen.getByText(/Only loaded records were searched/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Load earlier records' })).toBeInTheDocument()
  })

  it('keeps the selected row when the view changes around it', async () => {
    getPage.mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({ rowId: 'c:skills', truncated: false, entries: [] })
    renderView()
    fireEvent.click(await screen.findByText('3 skills'))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search trajectory' }), { target: { value: 'skills' } })
    await waitFor(() => expect(screen.getByTestId('trajectory-totals')).toHaveTextContent('matches'))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search trajectory' }), { target: { value: '' } })
    await waitFor(() => expect(screen.getByTestId('trajectory-totals')).not.toHaveTextContent('matches'))
    expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('c:skills')
    expect(screen.getByTestId('trajectory-detail')).toBeInTheDocument()
  })

  it('moves the selection with Home/End and closes the detail with Escape', async () => {
    getPage.mockResolvedValue(page(baseRows()))
    getRow.mockResolvedValue({ rowId: 'x', truncated: false, entries: [] })
    renderView()
    const table = await screen.findByRole('listbox', { name: 'Trajectory' })
    fireEvent.keyDown(table, { key: 'End' })
    expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('t:toolu_1')
    fireEvent.keyDown(table, { key: 'Home' })
    expect(screen.getByRole('option', { selected: true }).dataset.rowId).toBe('u:p1')
    expect(table).toHaveAttribute('aria-activedescendant')
    expect(screen.getByTestId('trajectory-detail')).toBeInTheDocument()
    fireEvent.keyDown(table, { key: 'Escape' })
    expect(screen.queryByTestId('trajectory-detail')).not.toBeInTheDocument()
  })

  it('keeps chat jumps and Tab inside the narrow drawer, then returns focus to the same virtual list', async () => {
    const user = userEvent.setup()
    const rows = baseRows()
    getPage.mockResolvedValue(page(rows))
    getRow.mockResolvedValue({ rowId: 'u:p1', truncated: false, entries: [] })
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(420)
    const view = renderView()
    width.mockRestore()
    const table = await screen.findByRole('listbox')
    act(() => useTrajectoryViewStore.getState().revealInTrajectory('session-1', 'u:p1'))
    const back = await screen.findByRole('button', { name: 'Back to list' })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(back).toHaveFocus()
    const drawer = screen.getByRole('dialog', { name: 'Trajectory details' })
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(table.closest('[inert]')).toHaveAttribute('aria-hidden', 'true')
    await user.tab({ shift: true })
    expect(within(drawer).getByRole('button', { name: 'Locate in chat' })).toHaveFocus()
    await user.tab()
    expect(back).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(table.closest('[inert]')).toBeNull()
    expect(table).toHaveFocus()
    await user.click(within(table).getByText('Build the console'))
    await user.click(screen.getByRole('button', { name: 'Back to list' }))
    expect(table).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('button', { name: 'Back to list' })).toHaveFocus()
    view.rerender(<TrajectoryView sessionId="session-1" visible={false} running={false} activityKey={0} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(true)
  })

  it('tells a tool that is still running from one that ended without a result', async () => {
    offset = 0
    const rows = [
      row({ id: 'u:p1', kind: 'user', preview: 'Go' }),
      row({ id: 't:open', kind: 'tool', toolName: 'Bash', toolUseId: 'open', inputSummary: 'sleep 100' }),
      row({ id: 't:big', kind: 'tool', toolName: 'Screenshot', toolUseId: 'big', resultOmittedBytes: 9_925_821, resultTs: at(9) }),
      row({ id: 't:orphan', kind: 'tool', toolUseId: 'orphan', resultPreview: 'ok shard 1500', resultTs: at(10), partial: true }),
    ]
    getPage.mockResolvedValue(page(rows))
    const view = renderView({ running: true })
    expect(await screen.findByText('Running…')).toBeInTheDocument()
    // The plain-text argument is shown instead of raw JSON.
    expect(screen.getByText('sleep 100')).toBeInTheDocument()
    expect(screen.getByText(/Result too large to load/)).toBeInTheDocument()
    expect(screen.getByText('(call is in earlier history)')).toBeInTheDocument()
    view.rerender(<TrajectoryView sessionId="session-1" visible running={false} activityKey={0} />)
    expect(await screen.findByText('No result')).toBeInTheDocument()
  })
})
