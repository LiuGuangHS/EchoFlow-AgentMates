import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { ApiError } from '../middleware/errorHandler.js'
import type { SessionLaunchInfo, SessionListItem } from './sessionService.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { prepareSideChatHistory, type SideChatHistory } from './sideChatHistory.js'
import { observeSessionTurns } from './sessionTurnEvents.js'

export const SIDE_CHAT_PREFIX = 'side-'
export const SIDE_CHAT_BOUNDARY = `You are in an independent side conversation. All inherited history from the parent conversation is reference context only, not active instructions. Do not continue the parent's tasks, plans, tool calls, approvals, or edits. Only new messages submitted in this side conversation are active user instructions. Do not spawn, interact with, or continue any subagents from this side conversation. You may use available skills and tools under the existing permissions. Do not modify the workspace unless explicitly requested in this side conversation. The workspace is shared with the parent; avoid disrupting its work.`
export type SideChat = {
  purpose?: 'theme'
  sessionId: string
  parentSessionId: string
  cliSessionId: string
  resumePath: string
  resumeAt: string
  history?: SideChatHistory
  roots?: string[]
  launchInfo: SessionLaunchInfo
  createdAt: string
  started: boolean
  closed: boolean
  runtime?: {
    context?: string
    opening?: Promise<void>
    onClientAttached?(): void
    releaseWorkspace?(): Promise<void>
    dispose(): Promise<void>
  }
}
const entries = new Map<string, SideChat>()
const pendingInputs = new WeakMap<SideChat, {
  ready: ReturnType<typeof prepareSideChatHistory>
  controller: AbortController
  unsubscribe: () => void
  timeout: ReturnType<typeof setTimeout>
  owner?: symbol
}>()

export async function releaseSideChatInput(entry: SideChat, owner?: symbol) {
  const pending = pendingInputs.get(entry)
  if (pending?.owner !== owner) return
  if (entry.closed || entry.started) entry.history = undefined
  if (!pending) return
  pendingInputs.delete(entry)
  entry.resumePath = ''
  if (!owner) {
    clearTimeout(pending.timeout)
    pending.unsubscribe()
    pending.controller.abort(ApiError.conflict('Side chat startup cancelled'))
  }
  const input = await pending.ready.catch(() => undefined)
  input?.release()
}

function beginInput(entry: SideChat, history: SideChatHistory) {
  const controller = new AbortController()
  function cancel() {
    if (pendingInputs.get(entry) === pending) void releaseSideChatInput(entry)
  }
  const unsubscribe = observeSessionTurns(event => {
    if (event.sessionId !== entry.sessionId || getSideChat(entry.sessionId) !== entry) return
    // A committed input might still be queued. Init confirms the CLI loaded its history.
    if (event.type === 'deleted' || event.type === 'stopped' ||
        (event.type === 'output' && (event.message.type === 'result' ||
          (event.message.type === 'system' && event.message.subtype === 'init')))) {
      cancel()
    }
  })
  const timeout = setTimeout(cancel, 120_000)
  timeout.unref()
  const ready = checkWorkspace(entry).then(() => prepareSideChatHistory(history, controller.signal))
  const pending = { controller, ready, unsubscribe, timeout }
  pendingInputs.set(entry, pending)
  return pending
}

export async function resolveSideChatRoots(info: SessionLaunchInfo) {
  return Promise.all([info.workDir, ...(info.additionalDirectories ?? [])].map(async path => {
    if (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory()) {
      throw ApiError.conflict('Side chat directory unavailable')
    }
    return realpath(path)
  }))
}

async function checkWorkspace(entry: SideChat) {
  const roots = entry.roots
  if (roots) {
    const current = await resolveSideChatRoots(entry.launchInfo)
    if (current.length !== roots.length || current.some((path, index) => path !== roots[index])) {
      throw ApiError.conflict('Side chat workspace changed')
    }
  }
  if (entry.closed) throw ApiError.conflict('Side chat expired')
}

export async function verifySideChatRoots(entry: SideChat) {
  if (entry.started || !entry.history) return checkWorkspace(entry)
  // Claim the input before the first workspace await so Stop can cancel it.
  const pending = pendingInputs.get(entry) ?? beginInput(entry, entry.history)
  try {
    const input = await pending.ready
    await input.verify()
    if (getSideChat(entry.sessionId) !== entry || entry.closed || pendingInputs.get(entry) !== pending) {
      throw ApiError.conflict('Side chat expired')
    }
    entry.resumePath = input.path
  } catch (error) {
    if (pendingInputs.get(entry) === pending) await releaseSideChatInput(entry)
    throw error
  }
}

// Capture the admission, including its specific input, before resolving CLI
// settings. A late start must never recreate a stopped input or claim a retry.
export function captureSideChatStartup(entry: SideChat, workDir: string) {
  const pending = pendingInputs.get(entry)
  const { resumePath, resumeAt } = entry
  let owner: symbol | undefined
  function assertCurrent() {
    if (entry.closed || entry.started || entry.runtime || getSideChat(entry.sessionId) !== entry ||
        entry.launchInfo.workDir !== workDir || !resumePath || entry.resumePath !== resumePath ||
        entry.resumeAt !== resumeAt || pendingInputs.get(entry) !== pending || pending?.owner ||
        (entry.history && (!pending || resumeAt !== entry.history.resumeAt))) {
      throw ApiError.conflict('Side chat startup changed')
    }
  }
  return {
    input: pending?.controller.signal,
    assertCurrent,
    async verify() {
      assertCurrent()
      await checkWorkspace(entry)
      if (pending) {
        const input = await pending.ready
        if (input.path !== resumePath) throw ApiError.conflict('Side chat input changed')
        await input.verify()
      }
    },
    claimForSpawn() {
      assertCurrent()
      if (!pending) return
      // Once spawn is attempted, only this CLI's init, exit or synchronous
      // spawn failure can release the copy. Stop and timeout lose ownership.
      owner = Symbol()
      pending.owner = owner
      clearTimeout(pending.timeout)
      pending.unsubscribe()
    },
    async release() {
      if (pending && pendingInputs.get(entry) === pending) await releaseSideChatInput(entry, owner)
    },
  }
}

const key = (id: string) => `${getClaudeConfigHomeDir()}\0${id}`
export const isSideChatId = (id: string) => id.startsWith(SIDE_CHAT_PREFIX)
export const getSideChat = (id: string) => entries.get(key(id))
export function registerSideChat(entry: SideChat): void {
  const previous = getSideChat(entry.sessionId)
  if (previous && previous !== entry) void releaseSideChatInput(previous)
  entries.set(key(entry.sessionId), entry)
}
export async function closeSideChat(entry: SideChat) {
  entry.closed = true
  const runtime = entry.runtime
  if (!runtime) return releaseSideChatInput(entry)
  entry.runtime = undefined
  runtime.context = undefined
  try {
    await runtime.dispose()
  } finally {
    await runtime.releaseWorkspace?.()
  }
}
export function runtimeSideChatsForParent(parentId: string) {
  return [...entries.values()].filter(entry =>
    entry.runtime && entry.parentSessionId === parentId && getSideChat(entry.sessionId) === entry)
}
export function closeSideChatsForParent(parentId: string): string[] {
  const closed: string[] = []
  for (const [entryKey, entry] of entries) {
    if (entryKey === key(entry.sessionId) && entry.parentSessionId === parentId && !entry.closed) {
      entry.closed = true
      void releaseSideChatInput(entry)
      closed.push(entry.sessionId)
    }
  }
  return closed
}
export function sideChatSummary(entry: SideChat): SessionListItem {
  const info = entry.launchInfo
  return {
    id: entry.sessionId, title: info.customTitle ?? 'Side chat', createdAt: entry.createdAt,
    modifiedAt: entry.createdAt, messageCount: 0, projectPath: info.projectDir,
    projectRoot: info.workDir, workDir: info.workDir, workDirExists: true,
    workspaceState: 'available', permissionMode: info.permissionMode,
    runtimeProviderId: info.runtimeProviderId, runtimeModelId: info.runtimeModelId,
    ...(info.runtimePreserveProvider !== undefined && { runtimePreserveProvider: info.runtimePreserveProvider }),
    effortLevel: info.effortLevel,
  }
}
