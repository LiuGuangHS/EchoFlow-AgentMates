import { expect, test } from 'bun:test'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createTaskStateBase } from '../Task.js'
import type { InProcessTeammateTaskState } from '../tasks/InProcessTeammateTask/types.js'
import { createShutdownTeamPrompt, hasTeammatesRequiringShutdown } from './print.js'
import { isShutdownTeamPrompt, SHUTDOWN_TEAM_PROMPT } from '../utils/swarm/teamShutdownPrompt.js'

test('a draft team with only its leader does not trigger shutdown', () => {
  const state = getDefaultAppState()
  const lead = {
    name: 'team-lead',
    tmuxSessionName: 'process',
    tmuxPaneId: '',
    cwd: '/fixture',
    spawnedAt: 1,
  }
  const teamContext = {
    teamName: 'draft',
    teamFilePath: '/fixture/teams/draft/config.json',
    leadAgentId: 'team-lead@draft',
    teammates: { 'team-lead@draft': lead },
  }
  expect(hasTeammatesRequiringShutdown(state)).toBe(false)
  expect(hasTeammatesRequiringShutdown({ ...state, teamContext })).toBe(false)
  const teammates = {
    ...teamContext.teammates,
    'worker@draft': { ...lead, name: 'worker' },
  }
  expect(hasTeammatesRequiringShutdown({
    ...state, teamContext: { ...teamContext, teammates },
  })).toBe(true)
})

test('an in-process teammate requires shutdown only while running', () => {
  const state = getDefaultAppState()
  const worker = {
    ...createTaskStateBase('worker', 'in_process_teammate', 'Draft worker'),
    type: 'in_process_teammate',
    status: 'running',
    identity: {
      agentId: 'worker@draft',
      agentName: 'worker',
      teamName: 'draft',
      planModeRequired: false,
      parentSessionId: 'draft-session',
    },
    prompt: 'Review the draft',
    awaitingPlanApproval: false,
    permissionMode: 'default',
    pendingUserMessages: [],
    isIdle: false,
    shutdownRequested: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
  } satisfies InProcessTeammateTaskState
  expect(hasTeammatesRequiringShutdown({ ...state, tasks: { worker } })).toBe(true)
  expect(hasTeammatesRequiringShutdown({
    ...state, tasks: { worker: { ...worker, status: 'completed' } },
  })).toBe(false)
})

test('shutdown instruction is model-visible but hidden from user history', () => {
  const command = createShutdownTeamPrompt()
  expect(command.mode).toBe('prompt')
  expect(command.isMeta).toBe(true)
  expect(command.value).toContain('requestShutdown')
  expect(isShutdownTeamPrompt([{ type: 'text', text: SHUTDOWN_TEAM_PROMPT }])).toBe(true)
  expect(isShutdownTeamPrompt('User quoted requestShutdown in a question')).toBe(false)
})
