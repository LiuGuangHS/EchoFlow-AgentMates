import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createToolUseContext,
  loadToolCaller,
} from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { PermissionMode } from '../../types/permissions.js'
import * as gracefulShutdownModule from '../../utils/gracefulShutdown.js'
import * as lockfile from '../../utils/lockfile.js'
import { getTeamFilePath } from '../../utils/swarm/teamHelpers.js'
import {
  clearDynamicTeamContext,
  setDynamicTeamContext,
} from '../../utils/teammate.js'
import * as mailbox from '../../utils/teammateMailbox.js'
import { type Input, SendMessageTool } from './SendMessageTool.js'

const TEAM = 'send-team'
const planApproval: Input = {
  to: 'worker',
  message: { type: 'plan_approval_response', request_id: 'plan-1', approve: true },
}

let configDir: string
let originalConfigDir: string | undefined
let originalTeams: string | undefined

beforeEach(async () => {
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  originalTeams = process.env.ECHOFLOW_AGENT_TEAMS_ENABLED
  configDir = await mkdtemp(join(tmpdir(), 'agentmates-send-message-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.ECHOFLOW_AGENT_TEAMS_ENABLED = '1'
})

afterEach(async () => {
  clearDynamicTeamContext()
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  if (originalTeams === undefined) delete process.env.ECHOFLOW_AGENT_TEAMS_ENABLED
  else process.env.ECHOFLOW_AGENT_TEAMS_ENABLED = originalTeams
  await rm(configDir, { recursive: true, force: true })
})

function toolContext(mode: PermissionMode = 'default') {
  const state = getDefaultAppState()
  const member = (name: string) => ({
    name,
    tmuxSessionName: '',
    tmuxPaneId: '',
    cwd: configDir,
    spawnedAt: 1,
  })
  return createToolUseContext({
    ...state,
    toolPermissionContext: { ...state.toolPermissionContext, mode },
    teamContext: {
      teamName: TEAM,
      teamFilePath: getTeamFilePath(TEAM),
      leadAgentId: `team-lead@${TEAM}`,
      teammates: {
        [`team-lead@${TEAM}`]: member('team-lead'),
        [`worker@${TEAM}`]: member('worker'),
        [`reviewer@${TEAM}`]: member('reviewer'),
      },
    },
  })
}

async function call(input: Input, context = toolContext()) {
  const callTool = await loadToolCaller()
  const result = await callTool(SendMessageTool, input, context)
  return result.data
}

test.each([
  { mode: 'auto', expected: 'default' },
  { mode: 'plan', expected: 'default' },
  { mode: 'bubble', expected: 'default' },
  { mode: 'default', expected: 'default' },
  { mode: 'acceptEdits', expected: 'acceptEdits' },
  { mode: 'bypassPermissions', expected: 'bypassPermissions' },
  { mode: 'dontAsk', expected: 'dontAsk' },
] satisfies {
  mode: PermissionMode
  expected: mailbox.PlanApprovalResponseMessage['permissionMode']
}[])(
  'worker can read a manual plan approval from a lead in $mode mode',
  async ({ mode, expected }) => {
    const context = toolContext(mode)
    expect(SendMessageTool.isEnabled()).toBe(true)
    const input = SendMessageTool.inputSchema.parse(planApproval)
    expect(await SendMessageTool.validateInput?.(input, context)).toEqual({
      result: true,
    })
    expect(await SendMessageTool.checkPermissions(input, context)).toMatchObject({
      behavior: 'allow',
    })
    expect(await call(input, context)).toMatchObject({
      success: true,
      request_id: 'plan-1',
    })

    const inbox = await mailbox.readMailbox('worker', TEAM)
    expect(inbox).toHaveLength(1)
    expect(inbox[0].from).toBe('team-lead')
    expect(mailbox.isPlanApprovalResponse(inbox[0].text)).toMatchObject({
      requestId: 'plan-1',
      approved: true,
      permissionMode: expected,
    })
    expect(context.getAppState().toolPermissionContext.mode).toBe(mode)
  },
)

test('a worker cannot send a manual plan approval to itself', async () => {
  setDynamicTeamContext({
    agentId: `worker@${TEAM}`,
    agentName: 'worker',
    teamName: TEAM,
    planModeRequired: true,
  })
  await expect(call(planApproval, toolContext('plan'))).rejects.toThrow(
    'Only the team lead can approve plans',
  )
  expect(await mailbox.readMailbox('worker', TEAM)).toEqual([])
})

describe('SendMessage when a mailbox write fails', () => {
  test('reports a held inbox lock instead of claiming the message was sent', async () => {
    expect(
      await mailbox.writeToMailbox(
        'worker',
        { from: 'team-lead', text: 'seed', timestamp: new Date().toISOString() },
        TEAM,
      ),
    ).toBe(true)
    const inboxPath = mailbox.getInboxPath('worker', TEAM)
    const release = await lockfile.lock(inboxPath, {
      lockfilePath: `${inboxPath}.lock`,
    })

    let data: Awaited<ReturnType<typeof call>>
    try {
      data = await call({
        to: 'worker',
        summary: 'rerun tests',
        message: 'Please rerun the tests',
      })
    } finally {
      await release()
    }

    expect(data).toEqual({
      success: false,
      message: "Failed to write to worker's inbox — nothing was sent. Try again.",
    })
    expect((await mailbox.readMailbox('worker', TEAM)).map(m => m.text)).toEqual([
      'seed',
    ])
  }, 15_000)

  test('names the broadcast recipients that did not receive the message', async () => {
    const teamDir = join(configDir, 'teams', TEAM)
    await mkdir(teamDir, { recursive: true })
    await writeFile(
      join(teamDir, 'config.json'),
      JSON.stringify({
        name: TEAM,
        createdAt: 1,
        leadAgentId: `team-lead@${TEAM}`,
        members: ['team-lead', 'worker', 'reviewer'].map(name => ({
          agentId: `${name}@${TEAM}`,
          name,
          joinedAt: 1,
          tmuxPaneId: '',
          cwd: configDir,
          subscriptions: [],
        })),
      }),
    )
    const write = spyOn(mailbox, 'writeToMailbox').mockImplementation(
      async recipient => recipient !== 'reviewer',
    )

    try {
      const data = await call({
        to: '*',
        summary: 'status',
        message: 'Status check',
      })

      expect(data).toMatchObject({
        success: false,
        recipients: ['worker'],
      })
      expect(data.message).toContain('1 of 2 teammate(s): worker')
      expect(data.message).toContain('inbox of reviewer')
    } finally {
      write.mockRestore()
    }
  })

  test('reports every structured protocol message that could not be written', async () => {
    const write = spyOn(mailbox, 'writeToMailbox').mockResolvedValue(false)

    try {
      expect(
        await call({
          to: 'worker',
          message: { type: 'shutdown_request', reason: 'work is done' },
        }),
      ).toMatchObject({
        success: false,
        message:
          "Failed to write the shutdown request to worker's inbox — nothing was sent. Try again.",
        target: 'worker',
      })
      expect(
        await call({
          to: 'worker',
          message: {
            type: 'plan_approval_response',
            request_id: 'plan-1',
            approve: true,
          },
        }),
      ).toEqual({
        success: false,
        message:
          "Failed to write the plan approval to worker's inbox — nothing was sent. Try again.",
        request_id: 'plan-1',
      })
      expect(
        await call({
          to: 'worker',
          message: {
            type: 'plan_approval_response',
            request_id: 'plan-2',
            approve: false,
            feedback: 'split the migration',
          },
        }),
      ).toEqual({
        success: false,
        message:
          "Failed to write the plan rejection to worker's inbox — nothing was sent. Try again.",
        request_id: 'plan-2',
      })

      setDynamicTeamContext({
        agentId: `worker@${TEAM}`,
        agentName: 'worker',
        teamName: TEAM,
        planModeRequired: false,
      })
      expect(
        await call({
          to: 'team-lead',
          message: {
            type: 'shutdown_response',
            request_id: 'shutdown-2',
            approve: false,
            reason: 'still migrating',
          },
        }),
      ).toEqual({
        success: false,
        message:
          "Failed to write the shutdown rejection to team-lead's inbox — nothing was sent. Try again.",
        request_id: 'shutdown-2',
      })
    } finally {
      write.mockRestore()
    }
  })

  test('keeps a teammate running when its shutdown approval cannot reach the lead', async () => {
    setDynamicTeamContext({
      agentId: `worker@${TEAM}`,
      agentName: 'worker',
      teamName: TEAM,
      planModeRequired: false,
    })
    const write = spyOn(mailbox, 'writeToMailbox').mockResolvedValue(false)
    const shutdown = spyOn(
      gracefulShutdownModule,
      'gracefulShutdown',
    ).mockResolvedValue(undefined as never)

    try {
      const data = await call({
        to: 'team-lead',
        message: {
          type: 'shutdown_response',
          request_id: 'shutdown-1',
          approve: true,
        },
      })
      await new Promise<void>(resolve => setImmediate(resolve))

      expect(data).toMatchObject({ success: false, request_id: 'shutdown-1' })
      expect(data.message).toContain('worker is still running')
      expect(shutdown).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
      shutdown.mockRestore()
    }
  })
})
