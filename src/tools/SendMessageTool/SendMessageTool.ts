import { feature } from 'bun:bundle'
import { z } from 'zod/v4'
import { isReplBridgeActive } from '../../bootstrap/state.js'
import { getReplBridgeHandle } from '../../bridge/replBridgeHandle.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import { buildTool, findToolByName, type ToolDef } from '../../Tool.js'
import { findTeammateTaskByAgentId } from '../../tasks/InProcessTeammateTask/InProcessTeammateTask.js'
import {
  isLocalAgentTask,
  queuePendingMessage,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { isMainSessionTask } from '../../tasks/LocalMainSessionTask.js'
import { toAgentId } from '../../types/ids.js'
import { formatAgentId, generateRequestId } from '../../utils/agentId.js'
import { getAgentProfile } from '../../utils/agentProfile.js'
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { truncate } from '../../utils/format.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { parseAddress } from '../../utils/peerAddress.js'
import { canDiscoverPeers, getBridgePeerSender, getLocalPeerSender } from '../../utils/peerMessaging.js'
import { toExternalPermissionMode } from '../../utils/permissions/PermissionMode.js'
import { getDenyRuleForTool } from '../../utils/permissions/permissions.js'
import { semanticBoolean } from '../../utils/semanticBoolean.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { BackendType } from '../../utils/swarm/backends/types.js'
import { TEAM_LEAD_NAME } from '../../utils/swarm/constants.js'
import {
  hasResumableInProcessTeammate,
  resumeInProcessTeammate,
} from '../../utils/swarm/inProcessRunner.js'
import { readTeamFileAsync } from '../../utils/swarm/teamHelpers.js'
import { readTeamPlan } from '../../utils/swarm/teamPlanStore.js'
import {
  getAgentId,
  getAgentName,
  getTeammateColor,
  getTeamName,
  isInProcessTeammate,
  isTeamLead,
  isTeammate,
} from '../../utils/teammate.js'
import {
  createMailboxMessageId,
  createShutdownApprovedMessage,
  createShutdownRejectedMessage,
  createShutdownRequestMessage,
  isStructuredProtocolMessage,
  type PlanApprovalResponseMessage,
  writeToMailbox,
} from '../../utils/teammateMailbox.js'
import { resumeAgentBackground } from '../AgentTool/resumeAgent.js'
import { getSkillSelectionMessages } from '../SkillTool/explicitSkillRequest.js'
import { SEND_MESSAGE_TOOL_NAME } from './constants.js'
import { DESCRIPTION, getPrompt } from './prompt.js'
import { renderToolResultMessage, renderToolUseMessage } from './UI.js'

const StructuredMessage = lazySchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('shutdown_request'),
      reason: z.string().optional(),
    }),
    z.object({
      type: z.literal('shutdown_response'),
      request_id: z.string(),
      approve: semanticBoolean(),
      reason: z.string().optional(),
    }),
    z.object({
      type: z.literal('plan_approval_response'),
      request_id: z.string(),
      approve: semanticBoolean(),
      feedback: z.string().optional(),
    }),
  ]),
)

function createStandardInputSchema(peers: boolean) {
  return z.object({
    to: z
      .string()
      .describe(
        peers
          ? 'Recipient: teammate name, "*" for broadcast, "uds:<socket-path>" for a local peer, or "bridge:<session-id>" for a Remote Control peer (use ListPeers to discover)'
          : 'Recipient: teammate name, or "*" for broadcast to all teammates',
      ),
    summary: z
      .string()
      .optional()
      .describe(
        peers
          ? 'A 5-10 word preview, required for plain text sent to teammates or broadcast'
          : 'A 5-10 word summary shown as a preview in the UI (required when message is a string)',
      ),
    message: z.union([
      z.string().describe('Plain text message content'),
      StructuredMessage(),
    ]),
  })
}
const standardInputSchema = lazySchema(() => createStandardInputSchema(false))
const peerInputSchema = lazySchema(() => createStandardInputSchema(true))
const leanInputSchema = lazySchema(() => z.strictObject({
  to: z.string().describe('ID or name of a subagent started in this session'),
  message: z.string().describe('Follow-up instructions for the subagent'),
  summary: z.string().optional().describe('Short preview of the message'),
}))
function inputSchema(peers?: boolean) {
  if (getAgentProfile() === 'lean') return leanInputSchema()
  return (peers ?? canDiscoverPeers()) ? peerInputSchema() : standardInputSchema()
}
type InputSchema = ReturnType<typeof inputSchema>

export type Input = z.infer<InputSchema>

type PromptContext = Pick<Parameters<Tool['prompt']>[0], 'tools' | 'getToolPermissionContext'>

async function showPeers({ tools, getToolPermissionContext }: PromptContext) {
  if (getAgentProfile() === 'lean' || !tools) return false
  const list = findToolByName(tools, 'ListPeers')
  if (!list) return false
  // A retained pool can outlive a rule change. Probe the current export and
  // both senders after reading permissions, including on a schema cache hit.
  const permissions = await getToolPermissionContext()
  return !getDenyRuleForTool(permissions, list) && canDiscoverPeers(list)
}

const peerUnavailable = 'Cross-session messaging is unavailable in this build.'
const peerTextOnly = 'structured messages cannot be sent cross-session — only plain text'
const bareNameRequired = 'to must be a bare teammate name or "*" — there is only one team per session'

type PeerRoute =
  | { scheme: 'uds'; target: string; text: string; send: NonNullable<ReturnType<typeof getLocalPeerSender>> }
  | { scheme: 'bridge'; target: string; text: string; send: NonNullable<ReturnType<typeof getBridgePeerSender>> }
  | { error: string }

// Only ordinary names can reach the agent registry or team mailbox. Resolve
// again at delivery because the bridge can disconnect while approval is open.
function resolvePeerRoute(input: Input, context: ToolUseContext, sending = false): PeerRoute | null {
  const { scheme, target } = parseAddress(input.to)
  if (scheme === 'other') return null
  if (!target.trim()) return { error: 'address target must not be empty' }
  if (input.to.includes('@')) return { error: bareNameRequired }
  if (typeof input.message !== 'string') return { error: peerTextOnly }
  if (getAgentProfile() === 'lean') return { error: peerUnavailable }

  if (scheme === 'uds') {
    const send = getLocalPeerSender()
    return send ? { scheme, target, text: input.message, send } : { error: peerUnavailable }
  }
  const send = getBridgePeerSender()
  if (!send) return { error: peerUnavailable }
  // An outbound-only mirror has a handle but cannot identify a peer sender.
  if (!getReplBridgeHandle() || !isReplBridgeActive()) {
    return {
      error: sending
        ? `Remote Control disconnected before send — cannot deliver to ${input.to}`
        : 'Remote Control is not connected — cannot send to a bridge: target. Reconnect with /remote-control first.',
    }
  }
  const permissions = context.getAppState().toolPermissionContext
  // The permission engine skips safety prompts in bypass modes. A bridge
  // message is a user prompt on another machine and needs explicit consent.
  if (
    permissions.mode === 'bypassPermissions' ||
    (permissions.mode === 'plan' && permissions.isBypassPermissionsModeAvailable) ||
    permissions.shouldAvoidPermissionPrompts ||
    (sending && permissions.mode === 'dontAsk')
  ) {
    return { error: 'Bridge messages require explicit approval. Switch to a permission mode that prompts for approval.' }
  }
  return { scheme, target, text: input.message, send }
}

function getLeanMessageError(input: Input): string | undefined {
  if (typeof input.message !== 'string' || isStructuredProtocolMessage(input.message)) {
    return 'Lean mode supports plain text follow-ups to ordinary subagents only.'
  }
  if (!input.to.trim() || input.to === '*' || input.to.includes('@') || parseAddress(input.to).scheme !== 'other') {
    return 'Lean mode requires a subagent ID or name from this session; team and cross-session messaging are unavailable.'
  }
}

export type MessageRouting = {
  sender: string
  senderColor?: string
  target: string
  targetColor?: string
  summary?: string
  content?: string
}

export type MessageOutput = {
  success: boolean
  message: string
  routing?: MessageRouting
}

export type BroadcastOutput = {
  success: boolean
  message: string
  recipients: string[]
  routing?: MessageRouting
}

export type RequestOutput = {
  success: boolean
  message: string
  request_id: string
  target: string
}

export type ResponseOutput = {
  success: boolean
  message: string
  request_id?: string
}

export type SendMessageToolOutput =
  | MessageOutput
  | BroadcastOutput
  | RequestOutput
  | ResponseOutput

function findTeammateColor(
  appState: {
    teamContext?: { teammates: { [id: string]: { color?: string } } }
  },
  name: string,
): string | undefined {
  const teammates = appState.teamContext?.teammates
  if (!teammates) return undefined
  for (const teammate of Object.values(teammates)) {
    if ('name' in teammate && (teammate as { name: string }).name === name) {
      return teammate.color
    }
  }
  return undefined
}

async function handleMessage(
  recipientName: string,
  content: string,
  summary: string | undefined,
  context: ToolUseContext,
): Promise<{ data: MessageOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)
  const senderName =
    getAgentName() || (isTeammate() ? 'teammate' : TEAM_LEAD_NAME)
  const senderColor = getTeammateColor()

  const written = await writeToMailbox(
    recipientName,
    {
      from: senderName,
      text: content,
      summary,
      timestamp: new Date().toISOString(),
      color: senderColor,
    },
    teamName,
  )
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write to ${recipientName}'s inbox — nothing was sent. Try again.`,
      },
    }
  }

  const recipientColor = findTeammateColor(appState, recipientName)

  return {
    data: {
      success: true,
      message: `Message sent to ${recipientName}'s inbox`,
      routing: {
        sender: senderName,
        senderColor,
        target: `@${recipientName}`,
        targetColor: recipientColor,
        summary,
        content,
      },
    },
  }
}

/**
 * Delivers a plain message to one teammate by name.
 *
 * Mail for an in-process teammate whose runner is gone -- it failed,
 * finished, was stopped or evicted -- would sit in an inbox nothing reads, so
 * the teammate is resumed from its transcript with the message as its next
 * prompt. A desktop process member needs only its inbox: the server restarts
 * a stopped member when mail arrives. A name that is on neither the team's
 * roster nor this process's teammates is an error, not an orphan inbox.
 */
async function handleTeammateMessage(
  recipientName: string,
  content: string,
  summary: string | undefined,
  context: ToolUseContext,
): Promise<{ data: MessageOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)
  if (!teamName || recipientName === TEAM_LEAD_NAME) {
    return handleMessage(recipientName, content, summary, context)
  }

  const task = findTeammateTaskByAgentId(
    formatAgentId(recipientName, teamName),
    appState.tasks,
  )
  if (task?.status === 'running') {
    return handleMessage(recipientName, content, summary, context)
  }

  const teamFile = await readTeamFileAsync(teamName)
  const member = teamFile?.members?.find(entry => entry.name === recipientName)
  if (member?.backendType === 'process') {
    const sent = await handleMessage(recipientName, content, summary, context)
    if (!sent.data.success || member.terminated !== true) return sent
    return {
      data: {
        ...sent.data,
        message: `${recipientName} was stopped; it is restarting from its saved conversation to read your message.`,
      },
    }
  }

  // In-process teammates live in the lead's process: a pane teammate or a
  // desktop worker cannot host one.
  const hostsInProcessTeammates = !isTeammate() || isInProcessTeammate()
  const isStoppedInProcessTeammate =
    task !== undefined ||
    member?.backendType === 'in-process' ||
    hasResumableInProcessTeammate(recipientName, teamName, teamFile?.createdAt)
  if (hostsInProcessTeammates && isStoppedInProcessTeammate) {
    return resumeTeammateWithMessage(
      recipientName,
      teamName,
      content,
      summary,
      context,
    )
  }

  const onRoster =
    member !== undefined ||
    Object.values(appState.teamContext?.teammates ?? {}).some(
      teammate => teammate.name === recipientName,
    )
  // Without a readable team file the name cannot be checked
  if (onRoster || !teamFile) {
    return handleMessage(recipientName, content, summary, context)
  }
  // A member of a desktop team plan awaiting the user's approval has no
  // roster entry yet; the server delivers its inbox once the plan launches.
  if (await isPendingTeamPlanMember(teamName, recipientName)) {
    const queued = await handleMessage(recipientName, content, summary, context)
    if (!queued.data.success) return queued
    return {
      data: {
        ...queued.data,
        message: `${recipientName} has not started yet; it reads your message once the user approves the team plan.`,
      },
    }
  }
  return {
    data: {
      success: false,
      message: isTeammate()
        ? `No teammate named '${recipientName}' is currently on team '${teamName}'. Message the lead to spawn one.`
        : `No teammate named '${recipientName}' is currently on team '${teamName}'. Spawn one with the Agent tool (name: '${recipientName}') first.`,
    },
  }
}

const PENDING_TEAM_PLAN_STATES = new Set(['draft', 'review_pending', 'launching'])

async function isPendingTeamPlanMember(
  teamName: string,
  name: string,
): Promise<boolean> {
  const plan = await readTeamPlan(teamName).catch(() => null)
  return (
    !!plan &&
    PENDING_TEAM_PLAN_STATES.has(plan.state) &&
    plan.members.some(member => member.name === name)
  )
}

async function resumeTeammateWithMessage(
  recipientName: string,
  teamName: string,
  content: string,
  summary: string | undefined,
  context: ToolUseContext,
): Promise<{ data: MessageOutput }> {
  const senderName =
    getAgentName() || (isTeammate() ? 'teammate' : TEAM_LEAD_NAME)
  try {
    const outcome = await resumeInProcessTeammate({
      agentName: recipientName,
      teamName,
      prompt: content,
      from: senderName,
      summary,
      context,
    })
    if (outcome.kind === 'already_running') {
      const queued = await handleMessage(
        recipientName,
        content,
        summary,
        context,
      )
      if (!queued.data.success) return queued
      return {
        data: {
          ...queued.data,
          message: `Teammate "${recipientName}" is already running; queued your message for its next turn.`,
        },
      }
    }
    return {
      data: {
        success: true,
        message:
          outcome.resumedMessageCount > 0
            ? `Teammate "${recipientName}" was not running; resumed it as an in-process teammate with ${outcome.resumedMessageCount} prior messages and your message as its next prompt.`
            : `Teammate "${recipientName}" was not running; resumed it as an in-process teammate (no prior transcript) with your message as its next prompt.`,
      },
    }
  } catch (error) {
    return {
      data: {
        success: false,
        message: `Failed to resume teammate "${recipientName}" — nothing was sent: ${errorMessage(error)}`,
      },
    }
  }
}

async function handleBroadcast(
  content: string,
  summary: string | undefined,
  context: ToolUseContext,
): Promise<{ data: BroadcastOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)

  if (!teamName) {
    throw new Error(
      'Not in a team context. Create a team with Teammate spawnTeam first, or set CLAUDE_CODE_TEAM_NAME.',
    )
  }

  const teamFile = await readTeamFileAsync(teamName)
  if (!teamFile) {
    throw new Error(`Team "${teamName}" does not exist`)
  }

  const senderName =
    getAgentName() || (isTeammate() ? 'teammate' : TEAM_LEAD_NAME)
  if (!senderName) {
    throw new Error(
      'Cannot broadcast: sender name is required. Set CLAUDE_CODE_AGENT_NAME.',
    )
  }

  const senderColor = getTeammateColor()
  const messageId = createMailboxMessageId()
  const timestamp = new Date().toISOString()

  const recipients: string[] = []
  for (const member of teamFile.members) {
    if (member.name.toLowerCase() === senderName.toLowerCase()) {
      continue
    }
    recipients.push(member.name)
  }

  if (recipients.length === 0) {
    return {
      data: {
        success: true,
        message: 'No teammates to broadcast to (you are the only team member)',
        recipients: [],
      },
    }
  }

  const failedRecipients: string[] = []
  for (const recipientName of recipients) {
    const written = await writeToMailbox(
      recipientName,
      {
        id: messageId,
        from: senderName,
        text: content,
        summary,
        timestamp,
        color: senderColor,
      },
      teamName,
    )
    if (!written) failedRecipients.push(recipientName)
  }

  if (failedRecipients.length > 0) {
    const delivered = recipients.filter(
      name => !failedRecipients.includes(name),
    )
    return {
      data: {
        success: false,
        message:
          delivered.length === 0
            ? `Failed to write to the inbox of ${failedRecipients.join(', ')} — nothing was sent. Try again.`
            : `Message broadcast to ${delivered.length} of ${recipients.length} teammate(s): ${delivered.join(', ')}. Failed to write to the inbox of ${failedRecipients.join(', ')} — they did not receive it. Message them directly instead of broadcasting again.`,
        recipients: delivered,
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Message broadcast to ${recipients.length} teammate(s): ${recipients.join(', ')}`,
      recipients,
      routing: {
        sender: senderName,
        senderColor,
        target: '@team',
        summary,
        content,
      },
    },
  }
}

async function handleShutdownRequest(
  targetName: string,
  reason: string | undefined,
  context: ToolUseContext,
): Promise<{ data: RequestOutput }> {
  const appState = context.getAppState()
  const teamName = getTeamName(appState.teamContext)
  const senderName = getAgentName() || TEAM_LEAD_NAME

  // A desktop member the user stopped has already shut down: it no longer
  // blocks TeamDelete. Mail would only make the server restart it, from its
  // whole conversation, to approve, and TeamDelete would refuse meanwhile.
  if (teamName) {
    const member = (await readTeamFileAsync(teamName))?.members.find(
      entry => entry.name === targetName,
    )
    if (member?.backendType === 'process' && member.terminated === true) {
      return {
        data: {
          success: true,
          message: `${targetName} is already stopped, so nothing was sent and no approval will come. It does not block TeamDelete.`,
          request_id: '',
          target: targetName,
        },
      }
    }
  }

  const requestId = generateRequestId('shutdown', targetName)

  const shutdownMessage = createShutdownRequestMessage({
    requestId,
    from: senderName,
    reason,
  })

  const written = await writeToMailbox(
    targetName,
    {
      from: senderName,
      text: jsonStringify(shutdownMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write the shutdown request to ${targetName}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
        target: targetName,
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Shutdown request sent to ${targetName}. Request ID: ${requestId}`,
      request_id: requestId,
      target: targetName,
    },
  }
}

async function handleShutdownApproval(
  requestId: string,
  context: ToolUseContext,
): Promise<{ data: ResponseOutput }> {
  const teamName = getTeamName()
  const agentId = getAgentId()
  const agentName = getAgentName() || 'teammate'

  logForDebugging(
    `[SendMessageTool] handleShutdownApproval: teamName=${teamName}, agentId=${agentId}, agentName=${agentName}`,
  )

  let ownPaneId: string | undefined
  let ownBackendType: BackendType | undefined
  if (teamName) {
    const teamFile = await readTeamFileAsync(teamName)
    if (teamFile && agentId) {
      const selfMember = teamFile.members.find(m => m.agentId === agentId)
      if (selfMember) {
        ownPaneId = selfMember.tmuxPaneId
        ownBackendType = selfMember.backendType
      }
    }
  }

  const approvedMessage = createShutdownApprovedMessage({
    requestId,
    from: agentName,
    paneId: ownPaneId,
    backendType: ownBackendType,
  })

  const written = await writeToMailbox(
    TEAM_LEAD_NAME,
    {
      from: agentName,
      text: jsonStringify(approvedMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )
  // Exiting without the approval reaching the lead would leave this member
  // on its roster indefinitely; stay up so the approval can be sent again.
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write the shutdown approval to ${TEAM_LEAD_NAME}'s inbox — nothing was sent and ${agentName} is still running. Try again.`,
        request_id: requestId,
      },
    }
  }

  if (ownBackendType === 'in-process') {
    logForDebugging(
      `[SendMessageTool] In-process teammate ${agentName} approving shutdown - signaling abort`,
    )

    if (agentId) {
      const appState = context.getAppState()
      const task = findTeammateTaskByAgentId(agentId, appState.tasks)
      if (task?.abortController) {
        task.abortController.abort()
        logForDebugging(
          `[SendMessageTool] Aborted controller for in-process teammate ${agentName}`,
        )
      } else {
        logForDebugging(
          `[SendMessageTool] Warning: Could not find task/abortController for ${agentName}`,
        )
      }
    }
  } else {
    if (agentId) {
      const appState = context.getAppState()
      const task = findTeammateTaskByAgentId(agentId, appState.tasks)
      if (task?.abortController) {
        logForDebugging(
          `[SendMessageTool] Fallback: Found in-process task for ${agentName} via AppState, aborting`,
        )
        task.abortController.abort()

        return {
          data: {
            success: true,
            message: `Shutdown approved (fallback path). Agent ${agentName} is now exiting.`,
            request_id: requestId,
          },
        }
      }
    }

    setImmediate(async () => {
      await gracefulShutdown(0, 'other')
    })
  }

  return {
    data: {
      success: true,
      message: `Shutdown approved. Sent confirmation to team-lead. Agent ${agentName} is now exiting.`,
      request_id: requestId,
    },
  }
}

async function handleShutdownRejection(
  requestId: string,
  reason: string,
): Promise<{ data: ResponseOutput }> {
  const teamName = getTeamName()
  const agentName = getAgentName() || 'teammate'

  const rejectedMessage = createShutdownRejectedMessage({
    requestId,
    from: agentName,
    reason,
  })

  const written = await writeToMailbox(
    TEAM_LEAD_NAME,
    {
      from: agentName,
      text: jsonStringify(rejectedMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    teamName,
  )
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write the shutdown rejection to ${TEAM_LEAD_NAME}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Shutdown rejected. Reason: "${reason}". Continuing to work.`,
      request_id: requestId,
    },
  }
}

async function handlePlanApproval(
  recipientName: string,
  requestId: string,
  context: ToolUseContext,
): Promise<{ data: ResponseOutput }> {
  const appState = context.getAppState()
  const teamName = appState.teamContext?.teamName

  if (!isTeamLead(appState.teamContext)) {
    throw new Error(
      'Only the team lead can approve plans. Teammates cannot approve their own or other plans.',
    )
  }

  const leaderMode = toExternalPermissionMode(appState.toolPermissionContext.mode)
  const approvalResponse: PlanApprovalResponseMessage = {
    type: 'plan_approval_response',
    requestId,
    approved: true,
    timestamp: new Date().toISOString(),
    // Approval exits plan mode. The mailbox's SDK mode set excludes CLI auto.
    permissionMode:
      leaderMode === 'plan' || leaderMode === 'auto' ? 'default' : leaderMode,
  }

  const written = await writeToMailbox(
    recipientName,
    {
      from: TEAM_LEAD_NAME,
      text: jsonStringify(approvalResponse),
      timestamp: new Date().toISOString(),
    },
    teamName,
  )
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write the plan approval to ${recipientName}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Plan approved for ${recipientName}. They will receive the approval and can proceed with implementation.`,
      request_id: requestId,
    },
  }
}

async function handlePlanRejection(
  recipientName: string,
  requestId: string,
  feedback: string,
  context: ToolUseContext,
): Promise<{ data: ResponseOutput }> {
  const appState = context.getAppState()
  const teamName = appState.teamContext?.teamName

  if (!isTeamLead(appState.teamContext)) {
    throw new Error(
      'Only the team lead can reject plans. Teammates cannot reject their own or other plans.',
    )
  }

  const rejectionResponse = {
    type: 'plan_approval_response',
    requestId,
    approved: false,
    feedback,
    timestamp: new Date().toISOString(),
  }

  const written = await writeToMailbox(
    recipientName,
    {
      from: TEAM_LEAD_NAME,
      text: jsonStringify(rejectionResponse),
      timestamp: new Date().toISOString(),
    },
    teamName,
  )
  if (!written) {
    return {
      data: {
        success: false,
        message: `Failed to write the plan rejection to ${recipientName}'s inbox — nothing was sent. Try again.`,
        request_id: requestId,
      },
    }
  }

  return {
    data: {
      success: true,
      message: `Plan rejected for ${recipientName} with feedback: "${feedback}"`,
      request_id: requestId,
    },
  }
}

export const SendMessageTool: Tool<InputSchema, SendMessageToolOutput> =
  buildTool({
    name: SEND_MESSAGE_TOOL_NAME,
    searchHint: 'send messages to agent teammates (swarm protocol)',
    maxResultSizeChars: 100_000,

    userFacingName() {
      return 'SendMessage'
    },

    get inputSchema(): InputSchema {
      return inputSchema(false)
    },
    shouldDefer: true,

    isEnabled() {
      return getAgentProfile() === 'lean' || isAgentSwarmsEnabled()
    },

    isReadOnly(input) {
      return typeof input.message === 'string'
    },

    // A tool-wide ask rule runs before checkPermissions. Keep that prompt
    // out of the auto-mode allowlist when a bridge sender is available.
    requiresUserInteraction() {
      return getAgentProfile() !== 'lean' && getBridgePeerSender() !== null
    },

    backfillObservableInput(input) {
      if ('type' in input) return
      if (typeof input.to !== 'string') return

      if (input.to === '*') {
        input.type = 'broadcast'
        if (typeof input.message === 'string') input.content = input.message
      } else if (typeof input.message === 'string') {
        input.type = 'message'
        input.recipient = input.to
        input.content = input.message
      } else if (typeof input.message === 'object' && input.message !== null) {
        const msg = input.message as {
          type?: string
          request_id?: string
          approve?: boolean
          reason?: string
          feedback?: string
        }
        input.type = msg.type
        input.recipient = input.to
        if (msg.request_id !== undefined) input.request_id = msg.request_id
        if (msg.approve !== undefined) input.approve = msg.approve
        const content = msg.reason ?? msg.feedback
        if (content !== undefined) input.content = content
      }
    },

    toAutoClassifierInput(input) {
      if (typeof input.message === 'string') {
        return `to ${input.to}: ${input.message}`
      }
      switch (input.message.type) {
        case 'shutdown_request':
          return `shutdown_request to ${input.to}`
        case 'shutdown_response':
          return `shutdown_response ${input.message.approve ? 'approve' : 'reject'} ${input.message.request_id}`
        case 'plan_approval_response':
          return `plan_approval ${input.message.approve ? 'approve' : 'reject'} to ${input.to}`
      }
    },

    async checkPermissions(input, context) {
      const route = resolvePeerRoute(input, context)
      if (route && 'error' in route) {
        return {
          behavior: 'deny',
          message: route.error,
          decisionReason: { type: 'safetyCheck', reason: route.error, classifierApprovable: false },
        }
      }
      if (route && 'scheme' in route && route.scheme === 'bridge') {
        return {
          behavior: 'ask' as const,
          message: `Send a message to Remote Control session ${input.to}? It arrives as a user prompt on the receiving Claude (possibly another machine) via Anthropic's servers.`,
          decisionReason: {
            type: 'safetyCheck',
            reason:
              'Cross-machine bridge message requires explicit user consent',
            classifierApprovable: false,
          },
        }
      }
      return { behavior: 'allow' as const, updatedInput: input }
    },

    async validateInput(input, context) {
      if (getAgentProfile() === 'lean') {
        const error = getLeanMessageError(input)
        return error ? { result: false, message: error, errorCode: 9 } : { result: true }
      }
      if (input.to.trim().length === 0) {
        return {
          result: false,
          message: 'to must not be empty',
          errorCode: 9,
        }
      }
      const route = resolvePeerRoute(input, context)
      if (route) {
        return 'error' in route
          ? { result: false, message: route.error, errorCode: 9 }
          : { result: true }
      }
      if (input.to.includes('@')) {
        return { result: false, message: bareNameRequired, errorCode: 9 }
      }
      if (typeof input.message === 'string') {
        if (isStructuredProtocolMessage(input.message)) {
          return {
            result: false,
            message:
              'reserved team protocol messages must use the structured message path',
            errorCode: 9,
          }
        }
        if (!input.summary || input.summary.trim().length === 0) {
          return {
            result: false,
            message: 'summary is required when message is a string',
            errorCode: 9,
          }
        }
        return { result: true }
      }

      if (input.to === '*') {
        return {
          result: false,
          message: 'structured messages cannot be broadcast (to: "*")',
          errorCode: 9,
        }
      }

      if (
        input.message.type === 'shutdown_response' &&
        input.to !== TEAM_LEAD_NAME
      ) {
        return {
          result: false,
          message: `shutdown_response must be sent to "${TEAM_LEAD_NAME}"`,
          errorCode: 9,
        }
      }

      if (
        input.message.type === 'shutdown_response' &&
        !input.message.approve &&
        (!input.message.reason || input.message.reason.trim().length === 0)
      ) {
        return {
          result: false,
          message: 'reason is required when rejecting a shutdown request',
          errorCode: 9,
        }
      }

      return { result: true }
    },

    async description() {
      return DESCRIPTION
    },

    async prompt(options) {
      return getPrompt(await showPeers(options))
    },

    mapToolResultToToolResultBlockParam(data, toolUseID) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result' as const,
        content: [
          {
            type: 'text' as const,
            text: jsonStringify(data),
          },
        ],
      }
    },

    async call(input, context, canUseTool, assistantMessage) {
      if (getAgentProfile() === 'lean') {
        const error = getLeanMessageError(input)
        if (error) return { data: { success: false, message: error } }
      }
      const route = resolvePeerRoute(input, context, true)
      if (route) {
        if ('error' in route) return { data: { success: false, message: route.error } }
        try {
          if (route.scheme === 'bridge') {
            const result = await route.send(route.target, route.text)
            if (!result.ok) {
              return { data: { success: false, message: `Failed to send to ${input.to}: ${result.error ?? 'unknown'}` } }
            }
          } else {
            await route.send(route.target, route.text)
          }
          const preview = input.summary || truncate(route.text, 50)
          return { data: { success: true, message: `“${preview}” → ${input.to}` } }
        } catch (e) {
          return { data: { success: false, message: `Failed to send to ${input.to}: ${errorMessage(e)}` } }
        }
      }

      // Route to in-process subagent by name or raw agentId before falling
      // through to ambient-team resolution. Stopped agents are auto-resumed.
      if (typeof input.message === 'string' && input.to !== '*') {
        const appState = context.getAppState()
        const registered = appState.agentNameRegistry.get(input.to)
        const agentId = registered ?? toAgentId(input.to)
        if (agentId) {
          const task = appState.tasks[agentId]
          if (isLocalAgentTask(task) && !isMainSessionTask(task)) {
            if (task.status === 'running') {
              queuePendingMessage(
                agentId,
                input.message,
                context.setAppStateForTasks ?? context.setAppState,
                getAgentProfile() === 'lean' ? getSkillSelectionMessages(context) : undefined,
              )
              return {
                data: {
                  success: true,
                  message: `Message queued for delivery to ${input.to} at its next tool round.`,
                },
              }
            }
            // task exists but stopped — auto-resume
            try {
              const result = await resumeAgentBackground({
                agentId,
                prompt: input.message,
                ...(getAgentProfile() === 'lean' && { promptOrigin: 'coordinator' as const }),
                toolUseContext: context,
                canUseTool,
                invokingRequestId: assistantMessage?.requestId,
              })
              return {
                data: {
                  success: true,
                  message: `Agent "${input.to}" was stopped (${task.status}); resumed it in the background with your message. You'll be notified when it finishes. Output: ${result.outputFile}`,
                },
              }
            } catch (e) {
              return {
                data: {
                  success: false,
                  message: `Agent "${input.to}" is stopped (${task.status}) and could not be resumed: ${errorMessage(e)}`,
                },
              }
            }
          } else {
            // task evicted from state — try resume from disk transcript.
            // agentId is either a registered name or a format-matching raw ID
            // (toAgentId validates the createAgentId format, so teammate names
            // never reach this block).
            try {
              const result = await resumeAgentBackground({
                agentId,
                prompt: input.message,
                ...(getAgentProfile() === 'lean' && { promptOrigin: 'coordinator' as const }),
                toolUseContext: context,
                canUseTool,
                invokingRequestId: assistantMessage?.requestId,
              })
              return {
                data: {
                  success: true,
                  message: `Agent "${input.to}" had no active task; resumed from transcript in the background with your message. You'll be notified when it finishes. Output: ${result.outputFile}`,
                },
              }
            } catch (e) {
              return {
                data: {
                  success: false,
                  message: `Agent "${input.to}" is registered but has no transcript to resume. It may have been cleaned up. (${errorMessage(e)})`,
                },
              }
            }
          }
        }
      }

      if (getAgentProfile() === 'lean') {
        return { data: { success: false, message: `Subagent '${input.to}' was not found in this session.` } }
      }

      if (typeof input.message === 'string') {
        if (input.to === '*') {
          return handleBroadcast(input.message, input.summary, context)
        }
        return handleTeammateMessage(
          input.to,
          input.message,
          input.summary,
          context,
        )
      }

      if (input.to === '*') {
        throw new Error('structured messages cannot be broadcast')
      }

      switch (input.message.type) {
        case 'shutdown_request':
          return handleShutdownRequest(input.to, input.message.reason, context)
        case 'shutdown_response':
          if (input.message.approve) {
            return handleShutdownApproval(input.message.request_id, context)
          }
          return handleShutdownRejection(
            input.message.request_id,
            input.message.reason!,
          )
        case 'plan_approval_response':
          if (input.message.approve) {
            return handlePlanApproval(
              input.to,
              input.message.request_id,
              context,
            )
          }
          return handlePlanRejection(
            input.to,
            input.message.request_id,
            input.message.feedback ?? 'Plan needs revision',
            context,
          )
      }
    },

    renderToolUseMessage,
    renderToolResultMessage,
  } satisfies ToolDef<InputSchema, SendMessageToolOutput>)

// buildTool spreads the definition. Defer the capability probe until use and
// keep the restricted view independent of other agents sharing this process.
export const sendMessageWithoutDiscovery = feature('UDS_INBOX')
  ? {
      ...SendMessageTool,
      get inputSchema() { return inputSchema(false) },
      async prompt() { return getPrompt(false) },
    }
  : SendMessageTool

Object.defineProperty(SendMessageTool, 'inputSchema', { get: inputSchema, enumerable: true, configurable: true })

// Take one visibility decision for both halves of the serialized tool. The
// caller's final agent tool pool can be narrower than the session tool pool.
export async function getSendMessageSchemaForRequest(tool: Tool, options: PromptContext) {
  if (tool !== SendMessageTool && tool !== sendMessageWithoutDiscovery) return
  const peers = tool === SendMessageTool && await showPeers(options)
  return {
    inputSchema: inputSchema(peers),
    get description() { return getPrompt(peers) },
  }
}
