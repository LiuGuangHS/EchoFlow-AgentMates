import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWindow } from 'electron'
import { readEnvWithLegacy } from '../../../src/shared/brandCompatibility'

export type WindowSmokeEnv = {
  ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG?: string
}

type WindowSmokeWindow = Pick<
  BrowserWindow,
  'getBounds' | 'getTitle' | 'isDestroyed' | 'isFocused' | 'isFullScreen' | 'isMaximized' | 'isMinimized' | 'isVisible'
> & {
  webContents?: Pick<BrowserWindow['webContents'], 'getURL' | 'isLoading'>
}

// The installer and Unix upgrade probes consume after-final-show. A visible
// error document and a healthy sidecar can both precede a failed React boot.
type WorkspaceWindow = WindowSmokeWindow & {
  webContents: Pick<BrowserWindow['webContents'], 'executeJavaScript' | 'getURL' | 'isLoading'>
}

export async function recordWorkspaceSmoke(window: WorkspaceWindow, env: WindowSmokeEnv = process.env) {
  if (!readEnvWithLegacy(env, 'ELECTRON_WINDOW_SMOKE_LOG')) return
  const controller = new AbortController()
  const deadline = delay(45_000, 'timeout', { signal: controller.signal }).catch(() => 'cancelled')
  try {
    while (!window.isDestroyed()) {
      const probe = window.webContents.executeJavaScript(`
        window.__AGENTMATES_BOOTSTRAPPED__ === true &&
        !!document.querySelector('#root .app-shell #sidebar-shell button:not(:disabled)') &&
        !!document.querySelector('#root .app-shell main#content-area')
      `).catch(() => false)
      const ready = await Promise.race([probe, deadline])
      if (window.isDestroyed()) return
      if (ready === 'timeout') {
        writeWindowSmokeSnapshot(window, 'workspace-not-ready', env)
        return
      }
      if (ready === true && window.isVisible()) {
        writeWindowSmokeSnapshot(window, 'after-final-show', env)
        return
      }
      await delay(250)
    }
  } finally {
    controller.abort()
  }
}

export function writeWindowSmokeSnapshot(
  window: WindowSmokeWindow | null,
  reason: string,
  env: WindowSmokeEnv = process.env,
) {
  const logPath = readEnvWithLegacy(env, 'ELECTRON_WINDOW_SMOKE_LOG')
  if (!logPath) return

  const payload = window
    ? {
        reason,
        destroyed: window.isDestroyed(),
        title: window.getTitle(),
        visible: window.isVisible(),
        focused: window.isFocused(),
        minimized: window.isMinimized(),
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        bounds: window.getBounds(),
        url: window.webContents?.getURL() ?? null,
        loading: window.webContents?.isLoading() ?? null,
      }
    : {
        reason,
        missingWindow: true,
      }

  appendFileSync(logPath, `${JSON.stringify({
    ts: new Date().toISOString(),
    ...payload,
  })}\n`)
}
