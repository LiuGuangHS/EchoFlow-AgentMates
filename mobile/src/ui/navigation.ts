import { router } from 'expo-router'
import type { PhoneSettingsTab, PhoneWorkspaceTarget } from '../../../src/shared/phoneWorkspace'
import { newTaskDraftKey } from '../core/newTask'
import { peekPendingTask } from '../core/pendingTask'
import type { Drafts } from '../state/storage'
import { parkedComposer } from './chat/queue'
import { workspaceFileRoute } from './files/filesModel'

/** 新任务页用 useLocalSearchParams 读目录，保护二次解码时的字面百分号。 */
export function routePathParam(path: string) {
  return path.replaceAll('%', '%25')
}

export function openWorkspaceFile(host: string, id: string, path: string) {
  router.push(workspaceFileRoute(host, id, path))
}

/**
 * 换电脑、加电脑、移除电脑之后回首页：退回栈里已有的首页（没有才替换成首页）。
 * 用 replace 会在栈上再压一个首页，每多一个都要跟着刷新列表重新渲染全部会话。
 */
export function goHome() {
  router.dismissTo('/')
}

type WorkspaceTargets = {
  drafts: Pick<Drafts, 'get'>
  open(target: PhoneWorkspaceTarget): void
}
type Workspace = { host: string; open(tab: PhoneSettingsTab): void; targets?: WorkspaceTargets }
let workspace: Workspace | undefined

// Native panels cover the live workspace. Reuse that document only while it owns this device.
export function bindWorkspaceSettings(host: string, open: Workspace['open'], targets?: WorkspaceTargets) {
  const binding = { host, open, targets }
  workspace = binding
  return () => {
    if (workspace === binding) workspace = undefined
  }
}

export function hasWorkspace(host: string) {
  return workspace?.host === host
}

function workspaceForTarget(host: string, target: PhoneWorkspaceTarget) {
  if (workspace?.host !== host || !workspace.targets) return
  if (target.type === 'session') {
    // Older IDs outside the renderer's socket format must stay on their native route.
    if (!/^[\w-]{1,64}$/.test(target.sessionId) || peekPendingTask(host, target.sessionId)) return
  }
  // Only the native editor can resume its text and parked materials.
  if (target.type !== 'scheduled') {
    const key = target.type === 'new' ? newTaskDraftKey(host, target.workDir) : host + ':' + target.sessionId
    if (workspace.targets.drafts.get(key) || parkedComposer(key)) return
  }
  return workspace.targets
}

export function canStartInWorkspace(host: string) {
  return !!workspaceForTarget(host, { type: 'new' })
}

export function openWorkspaceTarget(host: string, target: PhoneWorkspaceTarget): boolean {
  const targets = workspaceForTarget(host, target)
  if (!targets) return false
  targets.open(target)
  goHome()
  return true
}

export function openSession(host: string, sessionId: string, title?: string) {
  if (openWorkspaceTarget(host, { type: 'session', sessionId, ...(title && { title }) })) return
  router.push({ pathname: '/chat/[id]', params: { id: sessionId, host } })
}

export function openWorkspaceSettings(host: string, tab: PhoneSettingsTab) {
  if (workspace?.host !== host) return false
  workspace.open(tab)
  goHome()
  return true
}

export function openDeviceSettings(host?: string, tab?: PhoneSettingsTab) {
  if (host && openWorkspaceSettings(host, tab ?? 'general')) return
  // Older builds group the model and reasoning defaults on one native screen.
  if (host && tab) router.push({ pathname: '/models', params: { host } })
  else router.push('/settings')
}
