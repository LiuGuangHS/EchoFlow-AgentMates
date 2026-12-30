import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import type { TeamWorkbenchSnapshot } from '@/types/team'
import { AgentTeamsHandoff } from './AgentTeamsHandoff'
import { buildTeamHandoffs } from './teamHandoffModel'

function frame(): TeamWorkbenchSnapshot {
  const timestamp = '2026-12-30T08:00:00Z'
  return {
    version: '1', generatedAt: timestamp,
    team: {
      name: 'review', incarnationId: 'run', leadAgentId: 'lead@review',
      members: [{ agentId: 'writer@review', name: 'writer', role: 'writer', status: 'idle' }],
    },
    tasks: [{
      id: '3', subject: 'Draft', description: '', status: 'completed',
      blocks: [], blockedBy: [], taskListId: 'review',
    }],
    messages: [{
      id: 'a', taskId: '3', kind: 'system', protocolType: 'task_assignment', timestamp,
      from: 'lead', to: 'writer', recipients: ['writer'], text: 'Draft',
    }, {
      id: 'r', taskId: '3', kind: 'direct', timestamp,
      from: 'writer', to: 'lead', recipients: ['lead'], text: 'Two examples verified',
    }],
  }
}

describe('AgentTeamsHandoff', () => {
  beforeEach(() => useSettingsStore.setState({ locale: 'en' }))

  it('marks a reconstructed owner and exposes distinct message and task actions', () => {
    const onShowMessage = vi.fn()
    const onOpenTask = vi.fn()
    render(<AgentTeamsHandoff
      handoff={buildTeamHandoffs(frame()).get('3')!}
      onShowMessage={onShowMessage} onOpenTask={onOpenTask} showTaskLink
    />)
    expect(screen.getByRole('region', { name: 'Handoff summary' })).toBeTruthy()
    expect(screen.getByText('writer (inferred)')).toBeTruthy()
    expect(screen.getByText('Sent by lead')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByText('Two examples verified')).toBeTruthy()
    for (const label of ['Receipt confirmed', 'Human acceptance']) {
      expect(screen.getByText(label).nextElementSibling?.textContent).toBe('Unknown')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Go to assignment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Go to report' }))
    expect(onShowMessage.mock.calls).toEqual([['a'], ['r']])
    const task = screen.getByRole('button', { name: 'View task #3' })
    fireEvent.click(task)
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith('3', task)
  })

  it('labels incomplete evidence and omits actions without a usable reference', () => {
    const partial = frame()
    partial.omittedMessageCount = 2
    partial.messages = []
    render(<AgentTeamsHandoff handoff={buildTeamHandoffs(partial).get('3')!} onShowMessage={vi.fn()} />)
    expect(screen.getByText(/record is truncated/i)).toBeTruthy()
    for (const label of ['Owner', 'Assignment sent', 'Report evidence']) {
      expect(screen.getByText(label).nextElementSibling?.textContent).toBe('Unknown')
    }
    expect(screen.queryByRole('button')).toBeNull()
  })
})
