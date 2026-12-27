import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { recordWorkspaceSmoke, writeWindowSmokeSnapshot } from './windowSmoke'

function visibleWindow() {
  return {
    getBounds: () => ({ x: 10, y: 20, width: 1280, height: 820 }),
    getTitle: () => 'Claude Code Companion',
    isDestroyed: () => false,
    isFocused: () => true,
    isFullScreen: () => false,
    isMaximized: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    webContents: {
      getURL: () => 'file:///app.asar/dist/index.html',
      isLoading: () => false,
      executeJavaScript: vi.fn(async (_code: string) => false),
    },
  }
}

describe('Electron window smoke diagnostics', () => {
  it('stays disabled unless a log path is configured', async () => {
    expect(() => writeWindowSmokeSnapshot(null, 'disabled', {})).not.toThrow()
    const window = visibleWindow()
    await recordWorkspaceSmoke(window, {})
    expect(window.webContents.executeJavaScript).not.toHaveBeenCalled()
  })

  it('waits through a startup error page and a mounted loading screen for the workbench', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentmates-window-ready-'))
    const log = join(dir, 'smoke.jsonl')
    try {
      const window = visibleWindow()
      let stage = 0
      window.webContents.executeJavaScript.mockImplementation(async code => {
        stage++
        const view = { __AGENTMATES_BOOTSTRAPPED__: stage > 1 }
        const page = { querySelector: (selector: string) =>
          selector.includes('button') ? stage >= 3 : stage >= 4 }
        return new Function('window', 'document', 'return (' + code + ')')(view, page)
      })
      await recordWorkspaceSmoke(window, { ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG: log })
      expect(stage).toBe(4)
      expect(JSON.parse(readFileSync(log, 'utf8'))).toMatchObject({ reason: 'after-final-show', visible: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not report success if the window closes during the probe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentmates-window-closed-'))
    const log = join(dir, 'smoke.jsonl')
    try {
      const window = visibleWindow()
      window.webContents.executeJavaScript.mockImplementation(async () => {
        window.isDestroyed = () => true
        return true
      })
      await recordWorkspaceSmoke(window, { ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG: log })
      expect(existsSync(log)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes a focused visible window snapshot for packaged UI diagnostics', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'agentmates-window-smoke-'))
    const logPath = join(tempDir, 'window-smoke.jsonl')
    try {
      writeWindowSmokeSnapshot(visibleWindow(), 'did-finish-load', {
        ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG: logPath,
      })

      const payload = JSON.parse(readFileSync(logPath, 'utf8'))
      expect(payload).toMatchObject({
        reason: 'did-finish-load',
        title: 'Claude Code Companion',
        visible: true,
        focused: true,
        minimized: false,
        url: 'file:///app.asar/dist/index.html',
      })
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
