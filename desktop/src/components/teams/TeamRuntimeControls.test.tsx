import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { teamPlansApi, type TeamRuntimeControl } from '@/api/teamPlans'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { TeamRuntimeControls } from './TeamRuntimeControls'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'

vi.mock('@/components/controls/ModelSelector', () => ({
  ModelSelector: (props: { ariaLabel: string; onRuntimeSelectionChange: (next: { providerId: string; modelId: string }) => void }) =>
    <button aria-label={props.ariaLabel} onClick={() => props.onRuntimeSelectionChange({ providerId: 'fixture', modelId: 'new' })} />,
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useTeamPlanStore.setState({ bySession: {} })
})

function controlledTeam(control: TeamRuntimeControl, requestId = 'approve') {
  const leaderRuntime = { providerId: 'fixture', modelId: 'old' }
  const plan: TeamPlanRecord = {
    schemaVersion: 1, sessionId: 'lead', planId: 'p', teamName: 'team', incarnationId: 'i',
    revision: 3, state: 'running', workDir: '/fixture', createdAt: 1, updatedAt: 3,
    leaderRuntime, members: [], tasks: [],
    approvedSnapshot: { requestId, revision: 1, approvedAt: 2, leaderRuntime, members: [], tasks: [] },
  }
  return { plan, control, loading: false, busy: false, error: null, conflict: false }
}

it('counts confirmed holds separately from unknown exits and never resumes an approval', () => {
  useSettingsStore.setState({ locale: 'en' })
  const runtime = { providerId: 'fixture', modelId: 'old' }
  const held: TeamRuntimeControl['members'] = [
    { id: 'a', name: 'Build', sessionId: 'a1', state: 'paused', runtime, selectable: true, requestIds: [] },
    { id: 'b', name: 'Review', sessionId: 'b1', state: 'waiting_approval', runtime, selectable: false, requestIds: ['req'] },
  ]
  const entry = controlledTeam({ revision: 3, state: 'partial', members: [
    ...held, { id: 'c', name: 'Check', sessionId: 'c1', state: 'unknown', runtime, selectable: false, requestIds: [] },
  ] })
  useTeamPlanStore.setState({ bySession: { lead: entry } })
  render(<TeamRuntimeControls sessionId="lead" />)
  expect(screen.getByRole('status')).toHaveTextContent('Paused · 2/3')
  expect(screen.getByRole('status')).toHaveTextContent('1 available to resume')
  expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
  expect(screen.getByRole('checkbox', { name: 'Check' })).toBeDisabled()
  act(() => useTeamPlanStore.setState({ bySession: { lead: controlledTeam({ revision: 4, state: 'partial', members: held }) } }))
  expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
  expect(screen.getByRole('checkbox', { name: 'Review' })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: 'Build' })).toBeEnabled()
})

it('withdraws the resumable count while the control is unconfirmed or changing', () => {
  useSettingsStore.setState({ locale: 'en' })
  const runtime = { providerId: 'fixture', modelId: 'old' }
  const entry = controlledTeam({ revision: 2, state: 'paused', members: [
    { id: 'a', name: 'Build', sessionId: 'a1', state: 'paused', runtime, selectable: true, requestIds: [] },
  ] })
  useTeamPlanStore.setState({ bySession: { lead: entry } })
  render(<TeamRuntimeControls sessionId="lead" />)
  expect(screen.getByRole('status')).toHaveTextContent('1 available to resume')
  for (const change of [
    { loading: true }, { conflict: true }, { busy: true }, { error: 'offline' },
    { control: { ...entry.control, state: 'resuming' as const } },
    { control: { ...entry.control, state: 'pausing' as const } },
  ]) {
    act(() => useTeamPlanStore.setState({ bySession: { lead: { ...entry, ...change } } }))
    expect(screen.getByRole('status')).not.toHaveTextContent('available to resume')
  }
})

it('shows a live addition alongside the frozen parent and accepts an equivalent poll during Pause', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const runtime = { providerId: 'fixture', modelId: 'old' }
  const entry = controlledTeam({ revision: 2, state: 'paused', members: [
    { id: 'a', name: 'Review', sessionId: 'a1', state: 'waiting_approval', runtime, selectable: false, requestIds: ['req'] },
    { id: 'b', name: 'Build', sessionId: 'b1', state: 'idle', runtime, selectable: false, requestIds: [] },
  ] })
  entry.plan.parentPlanId = 'parent'
  entry.plan.launch = { status: 'running', memberIds: { b: 'b1' } }
  const send = vi.spyOn(teamPlansApi, 'control').mockResolvedValue(entry)
  useTeamPlanStore.setState({ bySession: { lead: entry } })
  render(<TeamRuntimeControls sessionId="lead" />)
  expect(screen.getByRole('status')).toHaveTextContent('Paused · 1/2')
  expect(screen.getByRole('status')).toHaveTextContent('0 available to resume')
  expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull()
  expect(screen.getByRole('checkbox', { name: 'Review' })).toBeDisabled()
  const pause = screen.getByRole('button', { name: 'Pause' })
  pause.addEventListener('click', () => useTeamPlanStore.setState({ bySession: { lead: structuredClone(entry) } }), { once: true })
  await act(async () => { fireEvent.click(pause) })
  expect(send).toHaveBeenCalledExactlyOnceWith(entry.plan, 'pause', 2, expect.any(String), undefined)
})

it.each(['approval', 'control', 'team'])('retires a rendered resume and selection when the %s changes during click', change => {
  useSettingsStore.setState({ locale: 'en' })
  const runtime = { providerId: 'fixture', modelId: 'old' }
  const entry = controlledTeam({ revision: 1, state: 'paused', members: [
    { id: 'a', name: 'Build', sessionId: 'a1', state: 'paused', runtime, selectable: true, requestIds: [] },
  ] })
  const next = controlledTeam(entry.control, change === 'approval' ? 'retry' : 'approve')
  if (change === 'control') next.control = { ...entry.control, revision: 2 }
  if (change === 'team') next.plan.teamName = 'other-team'
  const send = vi.spyOn(teamPlansApi, 'control').mockResolvedValue(next)
  const approve = vi.spyOn(teamPlansApi, 'act').mockResolvedValue(next)
  useTeamPlanStore.setState({ bySession: { lead: entry } })
  render(<TeamRuntimeControls sessionId="lead" />)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Build' }))
  const resume = screen.getByRole('button', { name: /Resume/ })
  resume.addEventListener('click', () => useTeamPlanStore.setState({ bySession: { lead: next } }), { once: true })
  fireEvent.click(resume)
  expect(send).not.toHaveBeenCalled()
  expect(approve).not.toHaveBeenCalled()
  expect(screen.getByRole('checkbox', { name: 'Build' })).not.toBeChecked()
  expect(screen.getByRole('button', { name: /Resume/ })).toBeDisabled()
})

it('keeps running controls compact and shows individual durations after partial recovery', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const plan = { sessionId: 'lead', planId: 'p', incarnationId: 'i', revision: 3, state: 'running', members: [], tasks: [] } as unknown as TeamPlanRecord
  const member = { id: 'a', name: 'Tester', sessionId: 's', runtime: { providerId: 'fixture', modelId: 'old' }, requestIds: [] }
  const control: TeamRuntimeControl = { revision: 0, state: 'running', members: [
    { ...member, state: 'running', selectable: false },
  ] }
  const send = vi.spyOn(teamPlansApi, 'control').mockResolvedValue({ plan, control: {
    revision: 1, state: 'partial', members: [
      { ...member, state: 'start_failed', selectable: true, startedAt: 1000, finishedAt: 6000 },
    ],
  } })
  useTeamPlanStore.setState({ bySession: { lead: { plan, control, loading: false, busy: false, error: null, conflict: false } } })
  render(<TeamRuntimeControls sessionId="lead" />)
  expect(screen.queryByRole('checkbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  expect(send).toHaveBeenCalledWith(plan, 'pause', 0, expect.any(String), undefined)
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Tester' })).toHaveAccessibleDescription(/Launch failed.*5s/))
})

it('pauses after a remote launch and resumes only the selected failed member without saving old edits', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const runtime = { providerId: 'fixture', modelId: 'approved' }
  const member = { id: 'a', name: 'Build', agentType: 'builder', prompt: 'Build', runtime }
  const plan: TeamPlanRecord = {
    schemaVersion: 1, sessionId: 'lead', planId: 'p', teamName: 'team', incarnationId: 'i',
    revision: 3, state: 'running', workDir: '/tmp/fixture', createdAt: 1, updatedAt: 3,
    leaderRuntime: runtime, members: [member], tasks: [],
  }
  const control: TeamRuntimeControl = { revision: 4, state: 'running', members: [
    { ...member, sessionId: 'a1', state: 'running', selectable: false, requestIds: [] },
  ] }
  const partial: TeamRuntimeControl = { revision: 5, state: 'partial', members: [
    { ...member, sessionId: 'a1', state: 'start_failed', selectable: true, requestIds: [] },
    { id: 'b', name: 'Review', sessionId: 'b1', state: 'waiting_approval', selectable: false, runtime, requestIds: ['req'] },
    { id: 'c', name: 'Test', sessionId: 'c1', state: 'paused', selectable: true, runtime, requestIds: [] },
  ] }
  vi.spyOn(teamPlansApi, 'get').mockResolvedValueOnce({ plan: { ...plan, state: 'review_pending', revision: 1 } })
    .mockResolvedValue({ plan, control })
  const save = vi.spyOn(teamPlansApi, 'save').mockResolvedValue({ plan })
  const send = vi.spyOn(teamPlansApi, 'control').mockResolvedValueOnce({ plan, control: partial })
    .mockResolvedValueOnce({ plan, control: { ...partial, revision: 6 } })
  const store = useTeamPlanStore.getState()
  await store.refresh('lead')
  store.beginEdit('lead')
  store.edit('lead', { members: [{ ...member, runtime: { ...runtime, modelId: 'unsaved' } }] })
  render(<TeamRuntimeControls sessionId="lead" />)
  await act(async () => {
    await store.refresh('lead')
    await store.refresh('lead')
  })

  const pause = screen.getByRole('button', { name: 'Pause' })
  expect(pause).toBeEnabled()
  fireEvent.click(pause)
  const build = await screen.findByRole('checkbox', { name: 'Build' })
  expect(screen.getByRole('status')).toHaveTextContent('2 available to resume')
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(plan, 'pause', 4, expect.any(String), undefined)
  expect(screen.getByRole('checkbox', { name: 'Review' })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: 'Test' })).not.toBeChecked()
  fireEvent.click(build)
  fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Build' })).not.toBeChecked())
  expect(send).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenLastCalledWith(plan, 'resume', 5, expect.any(String), [{ id: 'a', sessionId: 'a1' }])
  expect(save).not.toHaveBeenCalled()
})

it('only the selected failed member can change model and start, approval stays with the original request', async () => {
  useSettingsStore.setState({ locale: 'en' })
  const plan = { sessionId: 'lead', planId: 'p', incarnationId: 'i', revision: 3, state: 'running', members: [], tasks: [] } as unknown as TeamPlanRecord
  const runtime = { providerId: 'fixture', modelId: 'old' }
  const control: TeamRuntimeControl = { revision: 1, state: 'paused', members: [
    { id: 'a', name: 'Done', sessionId: 'a1', state: 'completed', runtime, selectable: false, requestIds: [] },
    { id: 'b', name: 'Review', sessionId: 'b1', state: 'waiting_approval', runtime, selectable: false, requestIds: ['req'] },
    { id: 'c', name: 'Build', sessionId: 'c1', state: 'start_failed', runtime, selectable: true, requestIds: [] },
  ] }
  const send = vi.spyOn(teamPlansApi, 'control').mockResolvedValue({ plan, control: { ...control, revision: 2, state: 'partial' } })
  useTeamPlanStore.setState({ bySession: { lead: { plan, control, loading: false, busy: false, error: null, conflict: false } } })
  render(<TeamRuntimeControls sessionId="lead" />)
  expect(screen.getByRole('checkbox', { name: 'Done' })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: 'Review' })).toHaveAccessibleDescription('Awaiting approval')
  expect(screen.getByRole('checkbox', { name: 'Review' })).toBeDisabled()
  expect(screen.getByRole('button', { name: /Resume/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Build' }))
  fireEvent.click(screen.getByRole('button', { name: 'Build · Provider and model' }))
  fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
  expect(send).toHaveBeenCalledWith(plan, 'resume', 1, expect.any(String), [{
    id: 'c', sessionId: 'c1', runtime: { providerId: 'fixture', modelId: 'new' },
  }])
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Build' })).not.toBeChecked())
  expect(control.members[1]?.requestIds).toEqual(['req'])
})
