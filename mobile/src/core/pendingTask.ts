import { matchPromptCommand, type PromptCommandSelection } from '../../../src/shared/promptCommand'
import { serializeComposer, sessionTargets, type ComposerReference } from './composerReferences'
import { buildComposerMessage, visibleMessageText, type ComposerAttachment } from './chatComposer'
import type { ApiClient } from './client'
import type { ChatItem, PermissionMode, RuntimeConfig, Session } from './types'

export type PendingTask = {
  target?: {
    client: ApiClient
    workDir?: string
    permissionMode: PermissionMode
    agentProfile: 'standard' | 'lean'
    ordinaryProvider?: boolean
    /** Revision of the selected provider row, kept only for this in-memory handoff. */
    editRevision?: string
  }
  content: string
  selectedCommand?: PromptCommandSelection
  displayText?: string
  references?: ComposerReference[]
  runtime?: RuntimeConfig
  attachments: ComposerAttachment[]
}
const tasks = new Map<string, PendingTask>()
const key = (hostId: string, sessionId: string) =>
  JSON.stringify([hostId, sessionId])

export function putPendingTask(
  hostId: string,
  sessionId: string,
  task: PendingTask
) {
  const selectedCommand = matchPromptCommand(task.content, task.selectedCommand)
  const snapshot: PendingTask = {
    ...(task.target && { target: { ...task.target } }),
    content: task.content,
    ...(selectedCommand && { selectedCommand }),
    ...(task.displayText !== undefined ? { displayText: task.displayText } : {}),
    ...(task.references?.length ? { references: task.references.map((value) => ({ ...value })) } : {}),
    runtime: task.runtime && { ...task.runtime },
    attachments: task.attachments.map((value) => ({ ...value })),
  }
  tasks.set(key(hostId, sessionId), snapshot)
  return snapshot
}

/** The chat creates its own client. Recheck the original binding before changing runtime or sending. */
export function matchesPendingTarget(
  task: PendingTask,
  client: ApiClient | null,
  session: Pick<Session, 'archived' | 'messageCount' | 'workDir' | 'agentProfile' | 'permissionMode'>,
  permissionMode?: string,
) {
  if (session.archived || session.messageCount > 0) return false
  const target = task.target
  if (!target) return true
  return !!client && target.client.sameConnection(client) && session.messageCount === 0 &&
    (target.workDir === undefined || target.workDir === session.workDir) &&
    target.agentProfile === (session.agentProfile ?? 'standard') &&
    target.permissionMode === (permissionMode ?? session.permissionMode ?? 'default')
}
export function peekPendingTask(hostId: string, sessionId: string) {
  return tasks.get(key(hostId, sessionId))
}
/** Only the chat that claimed this exact snapshot may auto-send it. */
export function takePendingTask(hostId: string, sessionId: string, expected: PendingTask) {
  const identity = key(hostId, sessionId)
  return tasks.get(identity) === expected && tasks.delete(identity)
}
export function clearPendingTask(hostId: string, sessionId: string) {
  tasks.delete(key(hostId, sessionId))
}

export function clearHostPendingTasks(hostId: string) {
  for (const identity of tasks.keys()) {
    if (JSON.parse(identity)[0] === hostId) tasks.delete(identity)
  }
}

/**
 * A new task's content already carries the team request block, so it is sent as-is.
 * Show only the user's words in an input box; `team` tells the box the block is there.
 */
export function pendingTaskDraft(task: PendingTask) {
  const text = visibleMessageText(task.content)
  return { text: task.displayText ?? text, team: text !== task.content }
}

/** Rebuild the submitted content for history comparison only, never a live connection or send grant. */
export function firstTaskHistoryItem(
  host: string,
  session: string,
  value: {
    draft: string
    attachments: ComposerAttachment[]
    references: ComposerReference[]
    team: boolean
    expectedReplayUuid?: string
  },
  saved: ChatItem,
): ChatItem | undefined {
  if (!value.expectedReplayUuid || value.expectedReplayUuid !== saved.sourceMessageId) return
  try {
    const message = buildComposerMessage(
      serializeComposer(value.draft, value.references), value.attachments, value.team,
      sessionTargets(value.references, host, session),
    )
    return {
      id: value.expectedReplayUuid, type: 'user', text: message.content,
      expectedReplayUuid: value.expectedReplayUuid,
      // The host adds an upload path to inline images. Still compare every byte, MIME type and slot.
      attachments: message.attachments?.map((file, index) => file.type === 'image' && file.data && !file.path
        ? { ...file, path: saved.attachments?.[index]?.path } : file),
      sessionReferences: message.sessionReferences,
    }
  } catch {
    // A missing attachment or stale reference cannot prove delivery.
    return
  }
}
