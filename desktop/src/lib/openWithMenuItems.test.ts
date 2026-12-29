import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getTargetsForPath = vi.hoisted(() => vi.fn())
vi.mock('../stores/openTargetStore', () => ({
  useOpenTargetStore: {
    getState: () => ({ getTargetsForPath, openTarget: vi.fn(), editorTargetId: null }),
  },
}))

vi.mock('./desktopRuntime', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getServerBaseUrl: () => 'http://127.0.0.1:4321',
}))

import { buildOpenWithMenuItems, buildOpenWithMenuItemsForHref } from './openWithMenuItems'
import { sessionsApi, type WorkspaceReadFileResult } from '../api/sessions'
import { endConnection } from '../api/connectionLifetime'
import * as clipboard from './clipboard'
import { useUIStore } from '../stores/uiStore'

const t = (key: string, vars?: Record<string, string>) => (
  vars ? `${key}:${Object.values(vars).join(',')}` : key
)

describe('copy file content', () => {
  const path = 'notes/报告.md'
  const file = { state: 'ok', path, language: 'markdown', content: '正文', size: 6 } as const

  function copyContent() {
    const items = buildOpenWithMenuItems(
      { kind: 'file', absolutePath: '/work/' + path, relPath: path },
      [],
      { sessionId: 'session', t },
    )
    items.find(item => item.id === 'copy-content')!.onSelect()
  }

  beforeEach(() => {
    vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
    vi.spyOn(sessionsApi, 'getWorkspaceFile').mockResolvedValue(file)
    useUIStore.setState({ toasts: [] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useUIStore.setState({ toasts: [] })
  })

  it.each([{ truncated: true }, { readBytes: 6 }])('refuses a partial preview (%o) and explains why', async metadata => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockResolvedValue({ ...file, ...metadata, size: 2_000_000 })
    copyContent()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(clipboard.copyTextToClipboard).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toMatchObject([
      { type: 'error', message: expect.stringContaining('market.file.truncated') },
    ])
  })

  it('reports a failed read without replacing the clipboard', async () => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockRejectedValue(new Error('offline'))
    copyContent()
    await vi.waitFor(() => expect(useUIStore.getState().toasts).toMatchObject([
      { type: 'error', message: 'common.copyFailed' },
    ]))
    expect(clipboard.copyTextToClipboard).not.toHaveBeenCalled()
  })

  it.each([file, { ...file, content: '', size: 0, truncated: false, readBytes: 0 }])('copies complete text (%o)', async result => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockResolvedValue(result)
    copyContent()
    await vi.waitFor(() => expect(clipboard.copyTextToClipboard).toHaveBeenCalledWith(result.content))
    expect(sessionsApi.getWorkspaceFile).toHaveBeenCalledWith('session', path)
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('drops a late result from a previous connection', async () => {
    copyContent()
    endConnection()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(clipboard.copyTextToClipboard).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it('reports clipboard failure', async () => {
    vi.mocked(clipboard.copyTextToClipboard).mockResolvedValue(false)
    copyContent()
    await vi.waitFor(() => expect(useUIStore.getState().toasts).toMatchObject([
      { type: 'error', message: 'common.copyFailed' },
    ]))
  })
})

describe('copy file contents', () => {
  const path = 'notes/report.txt'
  const full: WorkspaceReadFileResult = {
    state: 'ok', path, language: 'text', size: 6, content: '中\r\n!',
  }

  function menu(file: string) {
    return buildOpenWithMenuItems({
      kind: 'file', absolutePath: '/w/' + file, relPath: file, previewable: true,
    }, [], { sessionId: 's1', t })
  }

  async function copy() {
    menu(path).find(item => item.id === 'copy-content')!.onSelect()
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
    vi.spyOn(sessionsApi, 'getWorkspaceFile').mockResolvedValue(full)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    useUIStore.setState({ toasts: [] })
  })

  it('rechecks the file on each click and leaves the clipboard alone when it has grown', async () => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockResolvedValueOnce(full)
      .mockResolvedValueOnce({ ...full, size: 20, readBytes: 6, truncated: true })
    await copy()
    expect(clipboard.copyTextToClipboard).toHaveBeenCalledWith(full.content)
    expect(useUIStore.getState().toasts).toEqual([])
    await copy()
    expect(sessionsApi.getWorkspaceFile).toHaveBeenCalledTimes(2)
    expect(sessionsApi.getWorkspaceFile).toHaveBeenLastCalledWith('s1', path)
    expect(clipboard.copyTextToClipboard).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().toasts).toMatchObject([{
      type: 'warning', message: 'common.copyFailed market.file.truncated',
    }])
  })

  it.each([
    { truncated: true },
    { readBytes: 6, size: 10 },
    { size: 10 },
    { state: 'binary' },
    { state: 'missing' },
    { state: 'too_large' },
    { state: 'error' },
    { previewType: 'image' },
    { previewType: 'pdf', content: undefined },
  ] as const)('does not copy an incomplete or non-text response %o', async fields => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockResolvedValue({ ...full, ...fields })
    await copy()
    expect(clipboard.copyTextToClipboard).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.at(-1)?.message).toContain('common.copyFailed')
  })

  it('reports a rejected read and a denied clipboard write', async () => {
    vi.mocked(sessionsApi.getWorkspaceFile).mockRejectedValueOnce(new Error('offline'))
    await copy()
    expect(clipboard.copyTextToClipboard).not.toHaveBeenCalled()
    vi.mocked(clipboard.copyTextToClipboard).mockResolvedValueOnce(false)
    await copy()
    expect(clipboard.copyTextToClipboard).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().toasts.map(toast => toast.message)).toEqual(['common.copyFailed', 'common.copyFailed'])
  })

  it('keeps path copy but omits the text request for image, document and media paths', () => {
    const extensions = ['PNG', 'gif', 'jpg', 'jpeg', 'svg', 'webp', 'avif', 'apng', 'pdf', 'xlsx', 'csv', 'mp3', 'zip']
    const aliases = ['logo.png/', 'logo.png/.', 'logo.png/child/..']
    for (const file of [...extensions.map(ext => 'output.' + ext), ...aliases]) {
      const ids = menu(file).map(item => item.id)
      expect(ids).toContain('copy-path')
      expect(ids, file).not.toContain('copy-content')
    }
    expect(sessionsApi.getWorkspaceFile).not.toHaveBeenCalled()
  })
})

describe('buildOpenWithMenuItemsForHref', () => {
  beforeEach(() => {
    getTargetsForPath.mockReset()
    useUIStore.setState({ toasts: [] })
  })

  afterEach(() => {
    useUIStore.setState({ toasts: [] })
  })

  it('says which file could not be opened instead of quietly not opening a menu', async () => {
    // A deliverable card carries a path taken from prose, so it can outlive the
    // file. The server refuses a path that is not there; that rejection used to
    // land in a floating promise and the click did nothing at all.
    getTargetsForPath.mockRejectedValue(new Error('Path does not exist: /w/gone.xlsx'))

    const items = await buildOpenWithMenuItemsForHref('gone.xlsx', {
      sessionId: 's1',
      workDir: '/w',
      t,
    })

    expect(items).toEqual([])
    // The real string, so the assertion covers the copy actually reaching the user
    // with the file named — not just that some toast was queued.
    expect(useUIStore.getState().toasts.at(-1)).toMatchObject({
      type: 'error',
      message: 'Could not open gone.xlsx. The file may have been moved or deleted.',
    })
  })

  it('builds the menu and stays quiet when the path resolves', async () => {
    getTargetsForPath.mockResolvedValue([
      { id: 'system-default', kind: 'system_default', label: 'System default', icon: 'system', platform: 'darwin' },
      { id: 'finder', kind: 'file_manager', label: 'Finder', icon: 'finder', platform: 'darwin' },
    ])

    const items = await buildOpenWithMenuItemsForHref('report.xlsx', {
      sessionId: 's1',
      workDir: '/w',
      t,
    })

    expect(items.map((item) => item.id)).toContain('system')
    expect(items.map((item) => item.id)).toContain('fm:finder')
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it.each(['C:/work/setup.exe', 'file:///work/output.parquet', '/work/output.parquet'])(
    'reports an unsupported file without resolving any targets for %s',
    async href => {
      expect(await buildOpenWithMenuItemsForHref(href, { sessionId: 's1', t })).toEqual([])
      expect(getTargetsForPath).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toMatchObject([{ type: 'error', message: 'workspace.document.unsupported' }])
    },
  )

  it.each(['#section', 'mailto:reader@example.com', 'javascript:unsafe.md'])(
    'does not treat %s as an unsupported file or offer an action',
    async href => {
      expect(await buildOpenWithMenuItemsForHref(href, { sessionId: 's1', t })).toEqual([])
      expect(getTargetsForPath).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toEqual([])
    },
  )

  it('does not consult the server for a URL reference', async () => {
    const items = await buildOpenWithMenuItemsForHref('https://example.com', {
      sessionId: 's1',
      t,
    })

    expect(items.map((item) => item.id)).toEqual(['in-app', 'system'])
    expect(getTargetsForPath).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([])
  })
})
