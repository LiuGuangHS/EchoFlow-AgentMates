import { router } from 'expo-router'
import type { PhoneSettingsControl, PhoneSettingsTab, PhoneWorkspaceTarget } from '../../../src/shared/phoneWorkspace'
import { peekPendingTask } from '../core/pendingTask'
import type { Drafts } from '../state/storage'
import { parkedComposer } from './chat/queue'
import { findTaskDraft } from './newtask/taskDraft'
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
  drafts: Pick<Drafts, 'get'> & Partial<Pick<Drafts, 'native'>>
  open(target: PhoneWorkspaceTarget): void
  imported?(sessionId: string, path: string): void
}
type Workspace = {
  host: string
  open(tab: PhoneSettingsTab, control?: PhoneSettingsControl): void
  targets?: WorkspaceTargets
  current(): boolean
}
let workspace: Workspace | undefined
const bindingListeners = new Set<() => void>()

function setWorkspace(next: Workspace | undefined) {
  workspace = next
  for (const listener of bindingListeners) listener()
}

// Native panels cover the live workspace. Reuse that document only while it owns this device.
export function bindWorkspaceSettings(host: string, open: Workspace['open'], targets?: WorkspaceTargets) {
  const binding: Workspace = { host, open, targets, current: () => workspace === binding }
  setWorkspace(binding)
  return () => {
    if (binding.current()) setWorkspace(undefined)
  }
}

/** 同一设备重开工作区也会换文档。只暴露本次登记的有效性，不交出打开页面的回调。 */
export function getWorkspaceBinding(host: string | undefined) {
  return workspace && workspace.host === host ? workspace.current : undefined
}

export function watchWorkspaceBinding(listener: () => void) {
  bindingListeners.add(listener)
  return () => { bindingListeners.delete(listener) }
}

export function hasWorkspace(host: string) {
  return workspace?.host === host
}

export function hasWorkspaceTargets(host: string) {
  return workspace?.host === host && !!workspace.targets
}

export function notifyWorkspaceImported(host: string, sessionId: string, path: string) {
  if (workspace?.host === host) workspace.targets?.imported?.(sessionId, path)
}

/** 面板和搜索共用同一恢复入口。 */
export function nativeNewTaskDraft(host: string, dir?: string, phoneRoot?: string) {
  if (workspace?.host !== host || !workspace.targets) return
  return findTaskDraft(workspace.targets.drafts, host, dir, phoneRoot)
}

function workspaceForTarget(host: string, target: PhoneWorkspaceTarget, phoneRoot?: string) {
  if (workspace?.host !== host || !workspace.targets) return
  if (target.type === 'session') {
    // Older IDs outside the renderer's socket format must stay on their native route.
    if (!/^[\w-]{1,64}$/.test(target.sessionId) || peekPendingTask(host, target.sessionId)) return
    const key = host + ':' + target.sessionId
    const { drafts } = workspace.targets
    if (drafts.get(key) || parkedComposer(key)) return
    // 纯附件首问缺件后只剩回执。未选目录的新稿也可能占用同名键。
    const first = drafts.native?.(host)?.get(key)
    if (first?.missing && first.sessionId === target.sessionId) return
  }
  if (target.type === 'new') {
    const draft = nativeNewTaskDraft(host, target.workDir, phoneRoot)
    // 搜索可以继续未指定目录的旧稿，项目行只恢复该目录的稿。
    if (draft && (!phoneRoot || draft.dir === target.workDir)) return
  }
  return workspace.targets
}

export function canStartInWorkspace(host: string, workDir?: string, phoneRoot?: string) {
  return !!workspaceForTarget(host, { type: 'new', workDir }, phoneRoot)
}

export function canOpenSessionInWorkspace(host: string, sessionId: string) {
  return !!workspaceForTarget(host, { type: 'session', sessionId })
}

export function openWorkspaceTarget(host: string, target: PhoneWorkspaceTarget, phoneRoot?: string): boolean {
  const binding = workspace
  const targets = workspaceForTarget(host, target, phoneRoot)
  if (!targets || !binding?.current()) return false
  targets.open(target)
  // A synchronous failure may dispose the document while posting the target.
  if (binding.current()) goHome()
  return true
}

export function openSession(host: string, sessionId: string, title?: string) {
  if (openWorkspaceTarget(host, { type: 'session', sessionId, ...(title && { title }) })) return
  openNativeSession(host, sessionId)
}

export function openNativeSession(host: string, sessionId: string) {
  router.push({ pathname: '/chat/[id]', params: { id: sessionId, host } })
}

export function openNativeNewTask(host: string, dir?: string) {
  router.push({ pathname: '/new', params: { host, ...(dir ? { dir: routePathParam(dir) } : {}) } })
}

export function openWorkspaceSettings(host: string, tab: PhoneSettingsTab, control?: PhoneSettingsControl) {
  if (workspace?.host !== host) return false
  workspace.open(tab, tab === 'general' ? control : undefined)
  goHome()
  return true
}

export function openDeviceSettings(host?: string, tab?: PhoneSettingsTab, control?: PhoneSettingsControl) {
  if (host && openWorkspaceSettings(host, tab ?? 'general', control)) return
  // Older builds group the model and reasoning defaults on one native screen.
  if (host && tab) router.push({ pathname: '/models', params: { host } })
  else router.push('/settings')
}
