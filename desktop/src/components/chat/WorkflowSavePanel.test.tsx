import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getRunMock, saveMock } = vi.hoisted(() => ({
  getRunMock: vi.fn(),
  saveMock: vi.fn(),
}))

vi.mock('../../api/workflows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/workflows')>()
  return {
    ...actual,
    workflowsApi: {
      ...actual.workflowsApi,
      getRun: getRunMock,
      save: saveMock,
    },
  }
})

import * as phone from '../../lib/phoneWorkspace'
import { useSessionStore } from '../../stores/sessionStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTabStore } from '../../stores/tabStore'
import { useWorkflowStore } from '../../stores/workflowStore'
import { WorkflowSavePanel } from './WorkflowSavePanel'

const SESSION_ID = 'workflow-save-session'
const RUN_ID = 'wf_save1234-abc'
const SCRIPT = [
  "export const meta = { name: 'generated-audit', description: 'Audit routes' }",
  "return await agent('scan routes')",
].join('\n')

function completeWorkflowThroughRuntimeEvents({
  sessionId = SESSION_ID,
  taskId = 'workflow-task-save',
  runId = RUN_ID,
  workflowName = 'generated-audit',
}: {
  sessionId?: string
  taskId?: string
  runId?: string
  workflowName?: string
} = {}) {
  const store = useWorkflowStore.getState()
  store.handleTaskEvent(sessionId, 'task_started', {
    task_id: taskId,
    task_type: 'local_workflow',
    workflow_name: workflowName,
    workflow_run_id: runId,
    description: 'Audit routes',
  })
  store.handleTaskEvent(sessionId, 'task_progress', {
    task_id: taskId,
    workflow_run_id: runId,
    workflow_progress: [
      { type: 'workflow_phase', index: 1, title: 'Scan' },
      {
        type: 'workflow_agent',
        index: 1,
        label: 'scan routes',
        state: 'done',
        phaseIndex: 1,
        phaseTitle: 'Scan',
        agentId: 'agent-save-1',
      },
    ],
  })
  store.handleTaskEvent(sessionId, 'task_notification', {
    task_id: taskId,
    workflow_run_id: runId,
    status: 'completed',
    summary: 'Dynamic workflow completed',
  })
}

describe('WorkflowSavePanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({ locale: 'en' })
    useWorkflowStore.setState({ runs: {}, openRunId: null })
    getRunMock.mockResolvedValue({
      runId: RUN_ID,
      sessionId: SESSION_ID,
      workflowName: 'generated-audit',
      scriptPath: '/tmp/generated-audit.js',
      startedAt: 1,
      completedAgents: 1,
      script: SCRIPT,
      agents: [],
    })
    saveMock.mockResolvedValue({
      ok: true,
      name: 'release-audit',
      filePath: '/repo/.claude/workflows/release-audit.js',
    })
  })

  describe('phone workspace', () => {
    const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const detail = { sessionId, runId: RUN_ID, status: 'completed', workflowName: 'generated-audit', script: SCRIPT }
    let workspace: phone.PhoneWorkspace

    beforeEach(() => {
      workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      useTabStore.setState({
        activeTabId: sessionId,
        tabs: [{ sessionId, title: 'Project', type: 'session', status: 'idle' }],
      })
      useSessionStore.setState({
        activeSessionId: sessionId,
        sessions: [{
          id: sessionId, title: 'Project', createdAt: '', modifiedAt: '', messageCount: 1,
          projectPath: '/repo', workDir: '/repo', workDirExists: true,
        }],
      })
      completeWorkflowThroughRuntimeEvents({ sessionId })
      getRunMock.mockResolvedValue(detail)
      saveMock.mockResolvedValue({ ok: true, name: 'release-audit' })
    })

    afterEach(() => {
      vi.restoreAllMocks()
      useSessionStore.setState(useSessionStore.getInitialState(), true)
      useTabStore.setState(useTabStore.getInitialState(), true)
    })

    it.each(['project', 'user'])('saves the selected LAN script to %s once, retaining edits after refusal', async scope => {
      saveMock.mockRejectedValueOnce(new Error('Workflow disabled'))
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      const name = await screen.findByRole('textbox', { name: 'Command name' })
      expect(getRunMock).toHaveBeenCalledExactlyOnceWith(sessionId, RUN_ID)
      fireEvent.change(name, { target: { value: ' release-audit ' } })
      fireEvent.change(screen.getByRole('combobox', { name: 'Save scope' }), { target: { value: scope } })
      const save = screen.getByRole('button', { name: 'Save workflow' })
      fireEvent.click(save)
      expect(await screen.findByRole('alert')).toHaveTextContent('Workflow disabled')
      expect(saveMock).toHaveBeenCalledExactlyOnceWith(SCRIPT, scope, '/repo', 'release-audit')
      expect(name).toHaveValue(' release-audit ')
      fireEvent.click(save)
      expect(await screen.findByText(/Saved as \/release-audit/)).toBeVisible()
      expect(save).toBeDisabled()
      expect(saveMock).toHaveBeenCalledTimes(2)
    })

    it('uses the two LAN API routes and never treats a mismatched acknowledgement as success', async () => {
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
      const request = vi.spyOn(workspace, 'request')
        .mockResolvedValueOnce(Response.json(detail))
        .mockResolvedValueOnce(Response.json({ ok: true, name: 'another-command' }))
      const { workflowsApi } = await vi.importActual<typeof import('../../api/workflows')>('../../api/workflows')
      getRunMock.mockImplementationOnce(workflowsApi.getRun)
      saveMock.mockImplementationOnce(workflowsApi.save)
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Save workflow' }))
      expect(await screen.findByRole('alert')).toBeVisible()
      expect(screen.queryByText(/Saved as/)).toBeNull()
      expect(request.mock.calls).toEqual([
        ['GET', `/api/workflows/runs/${sessionId}/${RUN_ID}`, expect.any(AbortSignal), undefined],
        ['POST', '/api/workflows/save', expect.any(AbortSignal), {
          script: SCRIPT, scope: 'project', cwd: '/repo', name: 'generated-audit',
        }],
      ])
    })

    it.each(['user', 'project'])('saves the exact completed phone run to %s without reading or posting a script', async scope => {
      workspace.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
      const request = vi.spyOn(workspace, 'request')
        .mockResolvedValueOnce(Response.json({ ok: true, name: 'release-audit' }))
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      const field = await screen.findByRole('textbox', { name: 'Command name' })
      expect(field).toHaveValue('generated-audit')
      expect(getRunMock).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
      fireEvent.change(field, { target: { value: 'release-audit' } })
      fireEvent.change(screen.getByRole('combobox', { name: 'Save scope' }), { target: { value: scope } })
      const button = screen.getByRole('button', { name: 'Save workflow' })
      fireEvent.click(button)
      expect(await screen.findByText(/Saved as \/release-audit/)).toBeVisible()
      expect(button).toBeDisabled()
      expect(request).toHaveBeenCalledExactlyOnceWith('POST', '/api/workflows/save', expect.any(AbortSignal), {
        sessionId, runId: RUN_ID, taskId: 'workflow-task-save', scope, name: 'release-audit',
      })
      expect(saveMock).not.toHaveBeenCalled()
    })

    it.each(['other local project', 'remote', 'disconnected', 'changed project', 'lean'])('keeps %s out of run detail and save', state => {
      if (state === 'other local project') workspace.projectRoot = '/phone'
      if (state === 'remote') workspace.remote = true
      if (state === 'disconnected') workspace.connected = false
      if (state === 'lean') {
        useSessionStore.setState(s => ({ sessions: s.sessions.map(row => ({ ...row, agentProfile: 'lean' as const })) }))
      }
      render(<WorkflowSavePanel sessionId={sessionId} cwd={state === 'changed project' ? '/other' : '/repo'} onClose={vi.fn()} />)
      expect(getRunMock).not.toHaveBeenCalled()
      expect(saveMock).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toBeVisible()
    })

    it.each([
      { sessionId: 'other' }, { runId: 'wf_other123' }, { status: 'running' }, { script: '  ' },
    ])('rejects a mismatched or unusable LAN detail %o before allowing a retry', async change => {
      getRunMock.mockResolvedValueOnce({ ...detail, ...change })
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
      expect(screen.getByRole('alert')).toBeVisible()
      expect(screen.queryByRole('textbox')).toBeNull()
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('textbox')).toHaveValue('generated-audit')
      expect(saveMock).not.toHaveBeenCalled()
    })

    it('rechecks the current tab before saving a loaded script', async () => {
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      const save = await screen.findByRole('button', { name: 'Save workflow' })
      act(() => useTabStore.setState({ activeTabId: '__settings__' }))
      fireEvent.click(save)
      expect(saveMock).not.toHaveBeenCalled()
    })

    it('checks the native command name limit before sending a completed run', async () => {
      workspace.projectRoot = '/repo'
      vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
      const request = vi.spyOn(workspace, 'request')
        .mockResolvedValueOnce(Response.json({ ok: true, name: 'a'.repeat(252) }))
      render(<WorkflowSavePanel sessionId={sessionId} cwd="/repo" onClose={vi.fn()} />)
      const name = await screen.findByRole('textbox', { name: 'Command name' })
      const save = screen.getByRole('button', { name: 'Save workflow' })
      fireEvent.change(name, { target: { value: 'a'.repeat(253) } })
      expect(save).toBeDisabled()
      fireEvent.click(save)
      expect(request).not.toHaveBeenCalled()
      fireEvent.change(name, { target: { value: 'a'.repeat(252) } })
      expect(save).toBeEnabled()
      fireEvent.click(save)
      expect(await screen.findByRole('status')).toHaveTextContent('a'.repeat(252))
      expect(request).toHaveBeenCalledTimes(1)
    })
  })

  it('shows explicit help when this session has no completed workflow', () => {
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Save workflow')).toBeInTheDocument()
    expect(screen.getByText(/Complete a workflow in this session/)).toBeInTheDocument()
    expect(getRunMock).not.toHaveBeenCalled()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('saves a real completed run under the chosen /name', async () => {
    completeWorkflowThroughRuntimeEvents()

    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(getRunMock).toHaveBeenCalledWith(SESSION_ID, RUN_ID)
    })
    const name = await screen.findByRole('textbox', { name: 'Command name' })
    expect(name).toHaveValue('generated-audit')

    fireEvent.change(name, { target: { value: 'release-audit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledWith(
        SCRIPT,
        'project',
        '/repo',
        'release-audit',
      )
    })
    expect(await screen.findByText(/Saved as \/release-audit/)).toBeInTheDocument()
  })

  it.each(['save-workflow', 'help', 'status', 'config', 'model'])(
    'rejects desktop-reserved /%s without calling save',
    async reservedName => {
      completeWorkflowThroughRuntimeEvents()
      render(
        <WorkflowSavePanel
          sessionId={SESSION_ID}
          cwd="/repo"
          onClose={vi.fn()}
        />,
      )

      const name = await screen.findByRole('textbox', { name: 'Command name' })
      fireEvent.change(name, { target: { value: reservedName } })

      expect(screen.getByText(`/${reservedName} is reserved by the desktop. Choose another name.`)).toBeInTheDocument()
      const save = screen.getByRole('button', { name: 'Save workflow' })
      expect(save).toBeDisabled()
      fireEvent.click(save)
      expect(saveMock).not.toHaveBeenCalled()
    },
  )

  it('rejects a command name already available in the session', async () => {
    completeWorkflowThroughRuntimeEvents()
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        commands={[{ name: 'release-audit', description: 'Existing audit command' }]}
        onClose={vi.fn()}
      />,
    )

    const name = await screen.findByRole('textbox', { name: 'Command name' })
    fireEvent.change(name, { target: { value: 'Release-Audit' } })

    expect(screen.getByText('/Release-Audit is already an available command. Choose another name.')).toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save workflow' })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('does not overwrite a name saved earlier in the same panel', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000)
    completeWorkflowThroughRuntimeEvents({
      taskId: 'workflow-task-first',
      runId: 'wf_first123-abc',
      workflowName: 'first-audit',
    })
    now.mockReturnValue(2_000)
    completeWorkflowThroughRuntimeEvents({
      taskId: 'workflow-task-second',
      runId: 'wf_second12-abc',
      workflowName: 'second-audit',
    })
    now.mockRestore()
    getRunMock.mockImplementation((_sessionId: string, runId: string) =>
      Promise.resolve({
        runId,
        sessionId: SESSION_ID,
        workflowName:
          runId === 'wf_second12-abc' ? 'second-audit' : 'first-audit',
        scriptPath: `/tmp/${runId}.js`,
        startedAt: 1,
        completedAgents: 1,
        script: SCRIPT,
        agents: [],
      }),
    )
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    const name = await screen.findByRole('textbox', { name: 'Command name' })
    fireEvent.change(name, { target: { value: 'release-audit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))
    expect(await screen.findByText(/Saved as \/release-audit/)).toBeInTheDocument()

    fireEvent.change(screen.getByRole('combobox', { name: 'Completed run' }), {
      target: { value: 'workflow-task-first' },
    })
    await waitFor(() => {
      expect(getRunMock).toHaveBeenCalledWith(SESSION_ID, 'wf_first123-abc')
    })
    const nextName = await screen.findByRole('textbox', { name: 'Command name' })
    fireEvent.change(nextName, { target: { value: 'release-audit' } })

    expect(screen.getByText('/release-audit is already an available command. Choose another name.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeDisabled()
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it('locks run and form selection while a save is pending', async () => {
    completeWorkflowThroughRuntimeEvents()
    let resolveSave: (value: {
      ok: boolean
      name: string
      filePath: string
    }) => void = () => {}
    saveMock.mockImplementation(
      () => new Promise(resolve => {
        resolveSave = resolve
      }),
    )
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    const name = await screen.findByRole('textbox', { name: 'Command name' })
    fireEvent.change(name, { target: { value: 'release-audit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))

    expect(screen.getByRole('combobox', { name: 'Completed run' })).toBeDisabled()
    expect(name).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Save scope' })).toBeDisabled()

    await act(async () => {
      resolveSave({
        ok: true,
        name: 'release-audit',
        filePath: '/repo/.claude/workflows/release-audit.js',
      })
    })
    expect(await screen.findByText(/Saved as \/release-audit/)).toBeInTheDocument()
  })

  it('retries a failed run detail load without closing the panel', async () => {
    completeWorkflowThroughRuntimeEvents()
    getRunMock.mockRejectedValueOnce(new Error('artifact is not ready'))
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText(/artifact is not ready/)).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Completed run' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(getRunMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('textbox', { name: 'Command name' })).toHaveValue('generated-audit')
  })

  it('can switch to another completed run after the newest detail fails', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000)
    completeWorkflowThroughRuntimeEvents({
      taskId: 'workflow-task-older',
      runId: 'wf_older123-abc',
      workflowName: 'older-audit',
    })
    now.mockReturnValue(2_000)
    completeWorkflowThroughRuntimeEvents({
      taskId: 'workflow-task-newer',
      runId: 'wf_newer123-abc',
      workflowName: 'newer-audit',
    })
    now.mockRestore()
    getRunMock.mockImplementation((_sessionId: string, runId: string) => {
      if (runId === 'wf_newer123-abc') {
        return Promise.reject(new Error('newest artifact is missing'))
      }
      return Promise.resolve({
        runId,
        sessionId: SESSION_ID,
        workflowName: 'older-audit',
        scriptPath: '/tmp/older-audit.js',
        startedAt: 1,
        completedAgents: 1,
        script: SCRIPT,
        agents: [],
      })
    })
    render(
      <WorkflowSavePanel
        sessionId={SESSION_ID}
        cwd="/repo"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText(/newest artifact is missing/)).toBeInTheDocument()
    const runs = screen.getByRole('combobox', { name: 'Completed run' })
    expect(runs).toHaveValue('workflow-task-newer')
    fireEvent.change(runs, { target: { value: 'workflow-task-older' } })

    await waitFor(() => {
      expect(getRunMock).toHaveBeenCalledWith(SESSION_ID, 'wf_older123-abc')
    })
    expect(await screen.findByRole('textbox', { name: 'Command name' })).toHaveValue('older-audit')
  })
})
