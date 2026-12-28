import { router } from 'expo-router'
import type { PhoneSettingsTab } from '../../../src/shared/phoneWorkspace'

/**
 * 换电脑、加电脑、移除电脑之后回首页：退回栈里已有的首页（没有才替换成首页）。
 * 用 replace 会在栈上再压一个首页，每多一个都要跟着刷新列表重新渲染全部会话。
 */
export function goHome() {
  router.dismissTo('/')
}

type WorkspaceSettings = { host: string; open(tab: PhoneSettingsTab): void }
let workspace: WorkspaceSettings | undefined

// Native panels cover the live workspace. Reuse that document only while it owns this device.
export function bindWorkspaceSettings(host: string, open: WorkspaceSettings['open']) {
  const target = { host, open }
  workspace = target
  return () => {
    if (workspace === target) workspace = undefined
  }
}

export function openDeviceSettings(host?: string, tab?: PhoneSettingsTab) {
  if (workspace && workspace.host === host) {
    workspace.open(tab ?? 'general')
    goHome()
    return
  }
  // Older builds group the model and reasoning defaults on one native screen.
  if (host && tab) router.push({ pathname: '/models', params: { host } })
  else router.push('/settings')
}
