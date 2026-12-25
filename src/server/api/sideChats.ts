import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/v4'
import { createThemeStudioWorkspace, releaseThemeStudioWorkspace } from '../services/themeStudioWorkspace.js'
import { THEME_STUDIO_PARENT } from '../services/themeSchema.js'
import { sessionService } from '../services/sessionService.js'
import { conversationService } from '../services/conversationService.js'
import { closeSideChat, getSideChat, isSideChatId, registerSideChat, resolveSideChatRoots, SIDE_CHAT_PREFIX, type SideChat } from '../services/sideChatRegistry.js'
import { inheritAntigravityBinding, startAntigravitySession, type LocalRuntime } from '../services/sessionExecutionBinding.js'
import { readRuntimeHistory } from '../services/runtimeHistory.js'
import { closeSessionConnection, getSessionTurnState } from '../ws/handler.js'
import { ApiError } from '../middleware/errorHandler.js'
import { loadMessagesFromJsonlPath } from '../../utils/conversationRecovery.js'

const inputSchema = z.strictObject({ sideChatId: z.uuid().optional() })
const responded = new WeakSet<SideChat>()
const STUDIO_ATTACH_TIMEOUT_MS = 120_000
const waiting = new WeakMap<SideChat, number>()
async function response(req: Request, entry: SideChat, parentSessionId: string, local?: LocalRuntime): Promise<Response> {
  if (entry.parentSessionId !== parentSessionId || entry.closed) throw ApiError.conflict('Side chat ID is already used')
  if (entry.runtime && !local) throw new ApiError(403, 'Antigravity side chats require desktop control')
  waiting.set(entry, (waiting.get(entry) ?? 0) + 1)
  try {
    await entry.runtime?.opening
  } finally {
    waiting.set(entry, waiting.get(entry)! - 1)
  }
  if (req.signal.aborted) {
    if (!waiting.get(entry) && !responded.has(entry)) await closeSideChat(entry)
    return new Response(null, { status: 499 })
  }
  if (entry.closed) throw ApiError.conflict('Side chat has closed')
  responded.add(entry)
  return Response.json({
    sessionId: entry.sessionId, parentSessionId, workDir: entry.launchInfo.workDir,
    title: entry.launchInfo.customTitle, ephemeral: true,
    permissionMode: entry.launchInfo.permissionMode,
    ...(entry.runtime && { engine: 'antigravity' }),
  })
}

async function openRuntimeSideChat(req: Request, entry: SideChat, local: LocalRuntime, context?: string, checkParent?: () => Promise<void>) {
  const { sessionId, parentSessionId, launchInfo } = entry
  const { workDir, executionBinding, permissionMode } = launchInfo
  let attachTimer: ReturnType<typeof setTimeout> | undefined
  let attached = false
  const runtime: NonNullable<SideChat['runtime']> = {
    context,
    onClientAttached() {
      attached = true
      clearTimeout(attachTimer)
    },
    async releaseWorkspace() {
      clearTimeout(attachTimer)
      closeSessionConnection(sessionId, 'side chat closed')
      if (entry.purpose === 'theme') await releaseThemeStudioWorkspace(workDir)
    },
    async dispose() {
      local.browsers?.forget(sessionId)
      await local.host.closeSession(sessionId, true)
    },
  }
  entry.runtime = runtime
  registerSideChat(entry)
  runtime.opening = startAntigravitySession(local, sessionId, workDir, executionBinding, executionBinding?.modelId,
    permissionMode, launchInfo.additionalDirectories).then(async () => {
    if (entry.closed) return local.host.closeSession(sessionId, true)
    await checkParent?.()
    if (entry.purpose === 'theme' && !entry.closed && !attached) {
      attachTimer = setTimeout(() => {
        if (attached || entry.closed || entry.runtime !== runtime) return
        if (getSessionTurnState(sessionId) !== 'idle' || local.host.pendingApprovals(sessionId).length) return
        void closeSideChat(entry).catch(error => console.error('Could not release unclaimed theme studio', error))
      }, STUDIO_ATTACH_TIMEOUT_MS)
      attachTimer.unref()
    }
  }).catch(async () => {
    await closeSideChat(entry)
    throw ApiError.conflict('Could not open the independent Antigravity conversation')
  }).finally(() => { runtime.opening = undefined })
  return response(req, entry, parentSessionId, local)
}

export async function handleSideChatsRoute(req: Request, parentSessionId: string, childId?: string, local?: LocalRuntime): Promise<Response> {
  const theme = parentSessionId === THEME_STUDIO_PARENT
  if (theme && !local) throw new ApiError(403, 'Theme design requires desktop control')
  if (isSideChatId(parentSessionId)) throw ApiError.badRequest('Nested side chats are not supported')
  const parentInfo = theme ? undefined : await sessionService.getSessionLaunchInfo(parentSessionId)
  if (parentInfo?.agentProfile === 'lean') throw ApiError.conflict('Side chats are unavailable in lean sessions')
  if ((req.method === 'DELETE' || req.method === 'GET') && childId) {
    const entry = getSideChat(childId)
    if (!entry || entry.parentSessionId !== parentSessionId) throw ApiError.notFound('Side chat not found')
    if (entry.runtime && !local) throw new ApiError(403, 'Antigravity side chats require desktop control')
    if (req.method === 'GET') {
      if (entry.closed || (entry.runtime ? !local?.host.hasSession(childId) : entry.started && !conversationService.hasSession(childId))) {
        throw ApiError.notFound('Side chat expired')
      }
      return Response.json({ sessionId: childId })
    }
    if (!entry.runtime) closeSessionConnection(childId, 'side chat closed')
    await closeSideChat(entry)
    await conversationService.stopSessionAndWait(childId)
    return Response.json({ sessionId: childId, closed: true })
  }
  if (req.method !== 'POST' || childId) return new Response(null, { status: 405 })
  const text = await req.text()
  if (text.length > 1024) throw ApiError.badRequest('Side chat request is too large')
  let input: unknown
  try { input = text ? JSON.parse(text) : {} } catch { throw ApiError.badRequest('Invalid JSON') }
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) throw ApiError.badRequest('Invalid side chat request')
  const cliSessionId = parsed.data.sideChatId ?? crypto.randomUUID()
  const sessionId = SIDE_CHAT_PREFIX + cliSessionId
  const existing = getSideChat(sessionId)
  if (existing) return response(req, existing, parentSessionId, local)
  if (theme && local) {
    const workDir = await createThemeStudioWorkspace()
    const raced = getSideChat(sessionId)
    if (raced || req.signal.aborted) {
      await releaseThemeStudioWorkspace(workDir)
      return raced ? response(req, raced, parentSessionId, local) : new Response(null, { status: 499 })
    }
    const entry: SideChat = {
      purpose: 'theme', sessionId, parentSessionId, cliSessionId, resumePath: '', resumeAt: '',
      launchInfo: {
        workDir, projectDir: '', filePath: '', transcriptMessageCount: 0,
        customTitle: 'Theme studio', permissionMode: 'default',
      },
      createdAt: new Date().toISOString(), started: false, closed: false,
    }
    return openRuntimeSideChat(req, entry, local)
  }
  const info = parentInfo ?? await sessionService.getSessionLaunchInfo(parentSessionId)
  if (info?.agentProfile === 'lean') throw ApiError.conflict('Side chats are unavailable in lean sessions')
  if (!info) throw ApiError.notFound('Parent session not found')
  const permissionMode = info.permissionMode === 'bypassPermissions' ? 'default' : info.permissionMode ?? 'default'
  const roots = await resolveSideChatRoots(info)
  const checkParent = async () => {
    const parent = await sessionService.getSessionLaunchInfo(parentSessionId)
    if (!parent || parent.filePath !== info.filePath || parent.workDir !== info.workDir ||
        !isDeepStrictEqual(parent.executionBinding, info.executionBinding) ||
        !isDeepStrictEqual(parent.additionalDirectories, info.additionalDirectories) ||
        !isDeepStrictEqual(parent.repository, info.repository) || parent.permissionMode !== info.permissionMode ||
        !isDeepStrictEqual(await resolveSideChatRoots(parent), roots)) {
      throw ApiError.conflict('Parent session changed during side chat startup')
    }
  }
  if (info.executionBinding?.driverId === 'antigravity-acp') {
    const binding = inheritAntigravityBinding(parentSessionId, info)
    if (!local) throw new ApiError(403, 'Antigravity side chats require desktop control')
    const history = await readRuntimeHistory(info.filePath, parentSessionId, info.runtimeTail?.uuid, req.signal)
    await checkParent()
    if (req.signal.aborted) return new Response(null, { status: 499 })
    const raced = getSideChat(sessionId)
    if (raced) return response(req, raced, parentSessionId, local)
    const entry: SideChat = {
      roots, sessionId, parentSessionId, cliSessionId, resumePath: info.filePath, resumeAt: history.through,
      launchInfo: {
        ...info, permissionMode, filePath: '', runtimeTail: undefined, worktreeSession: undefined,
        transcriptMessageCount: 0, customTitle: 'Side chat', executionBinding: binding,
      },
      createdAt: new Date().toISOString(), started: false, closed: false,
    }
    return openRuntimeSideChat(req, entry, local, history.text, checkParent)
  }
  if (info.executionBinding && info.executionBinding.driverId !== 'legacy-echoflow-runtime') {
    throw ApiError.conflict('The bound runtime does not support CLI side chats')
  }
  // Capture a stable transcript boundary. The CLI truncates at this UUID even
  // if the parent appends more messages before the child starts.
  const { messages } = await loadMessagesFromJsonlPath(info.filePath)
  const last = messages.findLast(message => message.type !== 'system')
  if (!last) throw ApiError.conflict('Start a conversation before opening a side chat')
  await checkParent()
  const entry: SideChat = {
    roots, sessionId, parentSessionId, cliSessionId, resumePath: info.filePath, resumeAt: last.uuid,
    launchInfo: {
      ...info, permissionMode, filePath: '', repository: undefined, worktreeSession: undefined, transcriptMessageCount: 0, customTitle: 'Side chat',
      ...(info.executionBinding ? { executionBinding: { ...info.executionBinding, nativeSessionId: cliSessionId } } : {}),
    },
    createdAt: new Date().toISOString(), started: false, closed: false,
  }
  const raced = getSideChat(sessionId)
  if (raced) return response(req, raced, parentSessionId, local)
  registerSideChat(entry)
  return response(req, entry, parentSessionId, local)
}
