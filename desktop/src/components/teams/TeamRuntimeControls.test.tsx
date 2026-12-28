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
