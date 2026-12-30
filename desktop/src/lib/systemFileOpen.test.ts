import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  openPath: vi.fn(),
  listForPath: vi.fn(),
  openTarget: vi.fn(),
}))

vi.mock('./desktopHost', () => ({
  getDesktopHost: () => ({ shell: { openPath: mocks.openPath } }),
}))

vi.mock('../api/openTargets', () => ({
  openTargetsApi: {
    listForPath: mocks.listForPath,
    open: mocks.openTarget,
  },
}))

import { useTabStore } from '../stores/tabStore'
import { isForegroundSession, openLocalFileWithSystem, resolveAbsoluteOpenPath } from './systemFileOpen'

describe('systemFileOpen', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.openPath.mockResolvedValue(undefined)
  })

  it('resolves relative files against the session work directory', () => {
    expect(resolveAbsoluteOpenPath('reports/brief.docx', '/work/project')).toBe('/work/project/reports/brief.docx')
    expect(resolveAbsoluteOpenPath('/tmp/brief.docx', '/work/project')).toBe('/tmp/brief.docx')
  })

  it('only associates a file action with the foreground conversation', () => {
    const original = useTabStore.getState()
    try {
      useTabStore.setState({
        tabs: [
          { sessionId: 'chat', type: 'session', title: 'Chat', status: 'idle' },
          { sessionId: 'settings', type: 'settings', title: 'Settings', status: 'idle' },
        ],
        activeTabId: 'chat',
      })
      expect(isForegroundSession('chat')).toBe(true)
      useTabStore.setState({ activeTabId: 'settings' })
      expect(isForegroundSession('chat')).toBe(false)
      expect(isForegroundSession('settings')).toBe(false)
      useTabStore.setState({ activeTabId: null })
      expect(isForegroundSession('chat')).toBe(false)
    } finally {
      useTabStore.setState(original)
    }
  })

  it('preserves a Windows UNC target without treating it as workspace-relative', () => {
    expect(resolveAbsoluteOpenPath('\\\\server\\share\\brief.docx', 'C:/repo')).toBe('\\\\server\\share\\brief.docx')
  })

  it('uses the guarded Electron shell bridge when available', async () => {
    await openLocalFileWithSystem('/tmp/brief.docx')

    expect(mocks.openPath).toHaveBeenCalledWith('/tmp/brief.docx')
    expect(mocks.listForPath).not.toHaveBeenCalled()
  })

  it('never sends a sessionless system open to the phone shell or desktop target API', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    try {
      await expect(openLocalFileWithSystem('/work/tasks.md')).rejects.toThrow()
      expect(mocks.openPath).not.toHaveBeenCalled()
      expect(mocks.listForPath).not.toHaveBeenCalled()
      expect(mocks.openTarget).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('falls back to the validated server system target outside Electron', async () => {
    mocks.openPath.mockRejectedValue(new Error('desktop unavailable'))
    mocks.listForPath.mockResolvedValue({
      targets: [{ id: 'system-default', kind: 'system_default' }],
    })
    mocks.openTarget.mockResolvedValue({ ok: true })

    await openLocalFileWithSystem('/tmp/brief.docx')

    expect(mocks.listForPath).toHaveBeenCalledWith('/tmp/brief.docx')
    expect(mocks.openTarget).toHaveBeenCalledWith('system-default', '/tmp/brief.docx')
  })
})
