import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { openBrowser } = vi.hoisted(() => ({ openBrowser: vi.fn() }))
// The unified open entry point replaced the per-store `open` / `openPreview`
// pair: every caller now names a target and the controller decides the tab.
vi.mock('../../lib/workspace/openTarget', () => ({
  workspaceOpen: {
    file: (...args: unknown[]) => openPreviewFn(...args),
    browser: (...args: unknown[]) => openBrowser(...args),
    review: (...args: unknown[]) => openPreviewFn(...args),
    terminal: vi.fn(),
  },
  openWorkspaceTarget: vi.fn(),
}))
const serverUrl = vi.hoisted(() => vi.fn(() => 'http://127.0.0.1:4321'))
vi.mock('../../lib/desktopRuntime', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getServerBaseUrl: serverUrl,
}))

const ensureTargets = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const getTargetsForPath = vi.hoisted(() => vi.fn())
const openTargetFn = vi.hoisted(() => vi.fn())
const openTargets = vi.hoisted(() => [
  { id: 'code', kind: 'ide', label: 'VS Code', icon: '', platform: 'darwin' },
  { id: 'finder', kind: 'file_manager', label: 'Finder', icon: '', platform: 'darwin' },
])
getTargetsForPath.mockResolvedValue(openTargets)
vi.mock('../../stores/openTargetStore', () => ({
  useOpenTargetStore: {
    getState: () => ({ ensureTargets, getTargetsForPath, targets: openTargets, openTarget: openTargetFn }),
  },
}))

const openPreviewFn = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
// The workspace status probe moved to the content store; the workDir it
// reports is what resolves a relative reference to an absolute path.
vi.mock('../../stores/workspaceContentStore', () => {
  const state = {
    statusBySession: { s1: { workDir: '/work' } } as Record<string, { workDir?: string } | undefined>,
  }
  return {
    useWorkspaceContentStore: Object.assign(
      (selector: (s: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  }
})

const getWorkspaceFile = vi.hoisted(() => vi.fn().mockResolvedValue({ state: 'ok', content: 'file body' }))
const getWorkspaceTree = vi.hoisted(() => vi.fn().mockResolvedValue({ state: 'missing', path: '', entries: [] }))
// The turn ran a shell command, so a named file may be its output.
const shellTurn = { unlistedWrites: true }
// Unless a test says otherwise, every file a card names was just written.
const writtenNow = async (_sessionId: string, paths: string[]) => ({
  files: paths.map((path) => ({ path, state: 'file' as const, mtimeMs: Date.now() })),
})
const nothingOnDisk = async (_sessionId: string, paths: string[]) => ({
  files: paths.map((path) => ({ path, state: 'missing' as const })),
})
const statWorkspaceFiles = vi.hoisted(() => vi.fn())
statWorkspaceFiles.mockImplementation(writtenNow)
vi.mock('../../api/sessions', () => ({
  sessionsApi: { getWorkspaceFile, getWorkspaceTree, statWorkspaceFiles },
}))

const copyTextToClipboard = vi.hoisted(() => vi.fn().mockResolvedValue(true))
vi.mock('../../lib/clipboard', () => ({ copyTextToClipboard }))

vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn().mockResolvedValue(undefined) }))

const openPath = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const showItemInFolder = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const hostStatus = vi.hoisted(() => vi.fn())
vi.mock('../../lib/desktopHost', () => ({
  getDesktopHost: () => ({
    kind: 'electron',
    isDesktop: true,
    capabilities: { shell: true },
    remoteHosts: hostStatus.getMockImplementation() ? { request: hostStatus } : undefined,
    shell: { openPath, showItemInFolder },
  }),
}))

vi.mock('../../i18n', () => ({
  useTranslation: () => (k: string, v?: Record<string, string>) => (v?.target ? `${k}:${v.target}` : k),
  t: (key: string, vars?: { name: string }) => vars ? `${key}:${vars.name}` : key,
}))

vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign((sel: (s: { locale: string }) => unknown) => sel({ locale: 'en' }), {
    getState: () => ({ locale: 'en' }),
    subscribe: () => () => {},
  }),
}))

import { AssistantMessage } from './AssistantMessage'
import { ToastContainer } from '@/components/layout/Toast'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { resetDiskListingCacheForTests } from '../../hooks/useDiskConfirmedTargets'
import { resetWorkspaceFileStatsForTests } from '../../lib/workspaceFileStats'
import * as phoneWorkspace from '../../lib/phoneWorkspace'
import { useWorkspaceContentStore } from '../../stores/workspaceContentStore'
import { endConnection } from '../../api/connectionLifetime'

afterEach(() => {
  cleanup()
  useUIStore.setState({ toasts: [] })
  openPath.mockClear()
  showItemInFolder.mockReset().mockResolvedValue(undefined)
  hostStatus.mockReset()
  serverUrl.mockReset()
  openBrowser.mockReset()
  ensureTargets.mockReset().mockResolvedValue(undefined)
  getTargetsForPath.mockReset().mockResolvedValue(openTargets)
  openTargetFn.mockReset()
  openPreviewFn.mockReset().mockResolvedValue(undefined)
  copyTextToClipboard.mockReset().mockResolvedValue(true)
  getWorkspaceFile.mockReset().mockResolvedValue({ state: 'ok', content: 'file body' })
  getWorkspaceTree.mockReset().mockResolvedValue({ state: 'missing', path: '', entries: [] })
  statWorkspaceFiles.mockReset().mockImplementation(writtenNow)
  resetDiskListingCacheForTests()
  resetWorkspaceFileStatsForTests()
})

function delayNextTargets() {
  let resolve!: (targets: typeof openTargets) => void
  const pending = new Promise<typeof openTargets>((done) => { resolve = done })
  getTargetsForPath.mockReturnValueOnce(pending)
  return async () => {
    await act(async () => { resolve(openTargets) })
  }
}

describe('packaged phone output files', () => {
  const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
  const workDir = '/work/project'
  const messages: unknown[] = []

  afterEach(() => {
    delete useWorkspaceContentStore.getState().statusBySession[sessionId]
    messages.length = 0
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  function renderOutput() {
    vi.stubEnv('MODE', 'phone-workspace')
    const workspace = new phoneWorkspace.PhoneWorkspace({ postMessage: data => messages.push(JSON.parse(data)) })
    workspace.connected = true
    workspace.projectRoot = '/work'
    vi.spyOn(phoneWorkspace, 'getPhoneWorkspace').mockReturnValue(workspace)
    useWorkspaceContentStore.getState().statusBySession[sessionId] = {
      state: 'not_git_repo', workDir, branch: null, repoName: null, isGitRepo: false, changedFiles: [],
    }
    render(<AssistantMessage sessionId={sessionId}
      content={'[tasks.md](' + workDir + '/notes/tasks.md)'}
      turnChangedFiles={[workDir + '/notes/tasks.md']} turnOutputEvidence={{ unlistedWrites: false }} />)
  }

  it('opens the output card, trailing action and prose link in the same session file reader', async () => {
    renderOutput()
    fireEvent.click(await screen.findByRole('button', { name: 'assistantOutputs.openAria' }))
    fireEvent.click(screen.getByRole('button', { name: 'assistantOutputs.open' }))
    fireEvent.click(screen.getByRole('link', { name: 'tasks.md' }))
    expect(messages).toEqual(Array(3).fill({ type: 'file', sessionId, path: 'notes/tasks.md' }))
    expect(openPreviewFn).not.toHaveBeenCalled()
    expect(openPath).not.toHaveBeenCalled()
  })

  it('offers native preview and both copy actions without desktop target discovery', async () => {
    renderOutput()
    const trigger = await screen.findByRole('button', { name: 'openWith.title' })
    fireEvent.click(trigger)
    const items = await screen.findAllByRole('menuitem')
    expect(getTargetsForPath).not.toHaveBeenCalled()
    expect(items.map(item => item.textContent)).toEqual([
      'openWith.workspacePreview', 'openWith.copyPath', 'openWith.copyFileContent',
    ])
    fireEvent.click(items[0]!)
    expect(messages).toEqual([{ type: 'file', sessionId, path: 'notes/tasks.md' }])
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'openWith.copyPath' }))
    expect(copyTextToClipboard).toHaveBeenCalledWith(workDir + '/notes/tasks.md')
    fireEvent.contextMenu(screen.getByRole('link', { name: 'tasks.md' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'openWith.copyFileContent' }))
    expect(getWorkspaceFile).toHaveBeenCalledWith(sessionId, 'notes/tasks.md')
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith('file body'))
    expect(getTargetsForPath).not.toHaveBeenCalled()
    expect(openTargetFn).not.toHaveBeenCalled()
  })
})

describe('AssistantMessage file references', () => {
  it.each([
    ['[open](/work/My%20Notes.md)', '/work/My Notes.md'],
    ['[open](/work/literal%2520name.md)', '/work/literal%20name.md'],
    ['输出目录：`/other/QA%20root`\n[open](My%20Notes.md)', '/other/QA%20root/My Notes.md'],
  ])('opens the reconciled card and prose at the same parsed file for %s', async (content, path) => {
    // The server confirms only the actual disk path, so an encoded URI cannot
    // accidentally get a card just because a permissive mock says it exists.
    statWorkspaceFiles.mockImplementation(async (_sessionId: string, paths: string[]) => ({
      files: paths.map((candidate) => ({
        path: candidate, state: candidate === path ? 'file' : 'missing', mtimeMs: Date.now(),
      })),
    }))
    const view = render(<AssistantMessage
      sessionId="s1" content={content} turnChangedFiles={[]} turnOutputEvidence={shellTurn}
    />)
    fireEvent.click(await screen.findByRole('button', { name: 'assistantOutputs.openAria' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', path, {}))
    openPreviewFn.mockClear()
    fireEvent.click(screen.getByRole('link', { name: 'open' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', path, {}))
    view.unmount()
    resetWorkspaceFileStatsForTests()
    resetDiskListingCacheForTests()
    openPreviewFn.mockClear()

    // The exact changed-file match must keep the card when no unseen writes
    // can explain an unmatched output.
    render(<AssistantMessage
      sessionId="s1" content={content} turnChangedFiles={[path]} turnOutputEvidence={{ unlistedWrites: false }}
    />)
    fireEvent.click(await screen.findByRole('button', { name: 'assistantOutputs.openAria' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', path, {}))
  })

  // Native QA: the renderer had decoded the Markdown destination into data-file-path,
  // then the click router decoded that filesystem path a second time.
  it.each([
    ['[open](docs/literal%2520name.md)', 'docs/literal%20name.md', {}],
    ['[open](/work/literal%2525name.md:7:3)', '/work/literal%25name.md', { line: 7, column: 3 }],
    ['[open](C:/QA/literal%2523name.md#L9)', 'C:/QA/literal%23name.md', { line: 9 }],
    ['[open](file:///work/literal%252Fname.md)', '/work/literal%2Fname.md', {}],
    ['[open](docs/My%20Notes.md:3)', 'docs/My Notes.md', { line: 3 }],
    ['[open](file:///work/My%20Notes.md)', '/work/My Notes.md', {}],
    ['[open](file:///C:/QA/My%20Notes.md#L9)', 'C:/QA/My Notes.md', { line: 9 }],
    ['[open](docs/name%23hash.md#L2)', 'docs/name#hash.md', { line: 2 }],
    ['[open](docs/100%.md)', 'docs/100%.md', {}],
  ])('opens the exact disk path from rendered Markdown %s', async (content, path, reveal) => {
    render(<AssistantMessage sessionId="s1" content={content} />)
    fireEvent.click(screen.getByRole('link', { name: 'open' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', path, reveal))
    expect(statWorkspaceFiles).toHaveBeenCalledWith('s1', expect.arrayContaining([path]))
  })

  it.each(['%20', '%25', '%23', '%2F'])(
    'opens literal %s names in bare and inline-code references under the declared root', async (percent) => {
      const path = `docs/literal${percent}name.md`
      const content = `输出目录：\`/work/QA%20root\`\n\n${path}:7\n\n\`${path}:9:3\``
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.click(await screen.findByRole('link', { name: `${path}:7` }))
      expect(openPreviewFn).toHaveBeenCalledWith('s1', `/work/QA%20root/${path}`, { line: 7 })
      fireEvent.click(await screen.findByRole('link', { name: `${path}:9:3` }))
      expect(openPreviewFn).toHaveBeenCalledWith('s1', `/work/QA%20root/${path}`, { line: 9, column: 3 })
    },
  )

  describe('pending file menu', () => {
    it('drops ordinary open targets after a nested scroll and accepts a new lookup', async () => {
      const finish = delayNextTargets()
      const { container } = render(<AssistantMessage sessionId="s1" content="[open](docs/guide.md)" />)
      const trigger = screen.getByRole('link')
      fireEvent.contextMenu(trigger)
      fireEvent.scroll(container)
      await finish()
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.contextMenu(trigger)
      fireEvent.click(await screen.findByRole('menuitem', { name: 'openWith.copyPath' }))
      expect(copyTextToClipboard).toHaveBeenCalledWith('/work/docs/guide.md')
    })

    it('cancels on Escape before the targets arrive', async () => {
      const finish = delayNextTargets()
      render(<AssistantMessage sessionId="s1" content="[open](docs/guide.md)" />)
      const link = screen.getByRole('link')
      link.focus()
      fireEvent.contextMenu(link)
      expect(getTargetsForPath).toHaveBeenCalledWith('/work/docs/guide.md')
      fireEvent.keyDown(link, { key: 'Escape' })
      await finish()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(link).toHaveFocus()
    })

    it('keeps typing and Enter in the already focused composer', async () => {
      const finish = delayNextTargets()
      const submit = vi.fn()
      render(<>
        <AssistantMessage sessionId="s1" content="[open](docs/guide.md)" />
        <textarea onKeyDown={(event) => { if (event.key === 'Enter') submit() }} />
      </>)
      const composer = screen.getByRole('textbox')
      composer.focus()
      fireEvent.contextMenu(screen.getByRole('link'))
      fireEvent.keyDown(composer, { key: 'a' })
      fireEvent.input(composer, { target: { value: 'a' } })
      await finish()
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(submit).toHaveBeenCalledOnce()
      expect(composer).toHaveFocus()
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it.each(['focus', 'pointerdown'])('respects a subsequent %s even without a keypress', async (action) => {
      const finish = delayNextTargets()
      render(<>
        <AssistantMessage sessionId="s1" content="[open](docs/guide.md)" />
        <textarea />
      </>)
      fireEvent.contextMenu(screen.getByRole('link'))
      const composer = screen.getByRole('textbox')
      if (action === 'focus') composer.focus()
      else fireEvent.pointerDown(composer)
      await finish()
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('keeps the second file as the action target when the first resolves last', async () => {
      const finishFirst = delayNextTargets()
      const finishSecond = delayNextTargets()
      render(<AssistantMessage sessionId="s1" content="[first](one.md) [second](two.md)" />)
      fireEvent.contextMenu(screen.getByRole('link', { name: 'first' }))
      fireEvent.contextMenu(screen.getByRole('link', { name: 'second' }))
      await finishSecond()
      await finishFirst()
      fireEvent.click(screen.getByRole('menuitem', { name: 'openWith.copyPath' }))
      expect(copyTextToClipboard).toHaveBeenCalledWith('/work/two.md')
    })

    it('drops the first response while another message is still loading its menu', async () => {
      const finishFirst = delayNextTargets()
      const finishSecond = delayNextTargets()
      render(<>
        <AssistantMessage sessionId="s1" content="[first](one.md)" />
        <AssistantMessage sessionId="s1" content="[second](two.md)" />
      </>)
      fireEvent.contextMenu(screen.getByRole('link', { name: 'first' }))
      fireEvent.contextMenu(screen.getByRole('link', { name: 'second' }))
      await finishFirst()
      expect(screen.queryByRole('menu')).toBeNull()
      await finishSecond()
      fireEvent.click(screen.getByRole('menuitem', { name: 'openWith.copyPath' }))
      expect(copyTextToClipboard).toHaveBeenCalledWith('/work/two.md')
    })

    it('ignores a response after the message unmounts', async () => {
      const finish = delayNextTargets()
      const view = render(<AssistantMessage sessionId="s1" content="[open](docs/guide.md)" />)
      fireEvent.contextMenu(screen.getByRole('link'))
      view.unmount()
      render(<textarea autoFocus />)
      await finish()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.getByRole('textbox')).toHaveFocus()
    })
  })

  it('restores focus to the file link when Escape closes its menu', async () => {
    render(<AssistantMessage sessionId="s1" content={'[open](docs/guide.md)'} />)
    const link = screen.getByRole('link', { name: 'open' })
    link.focus()
    fireEvent.contextMenu(link)
    const items = await screen.findAllByRole('menuitem')
    const first = items[0]!
    await waitFor(() => expect(first).toHaveFocus())
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(items[1]).toHaveFocus()
    fireEvent.keyDown(items[1]!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(link).toHaveFocus()
  })

  it('uses the same literal percent filename in a Markdown context menu', async () => {
    render(<AssistantMessage sessionId="s1" content={'[open](docs/literal%2520name.md:7)'} />)
    fireEvent.contextMenu(screen.getByRole('link', { name: 'open' }))
    await waitFor(() => expect(getTargetsForPath).toHaveBeenCalledWith('/work/docs/literal%20name.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'openWith.copyPath' }))
    expect(copyTextToClipboard).toHaveBeenCalledWith('/work/docs/literal%20name.md')
  })

  it('opens the code view at the referenced line', async () => {
    // #1146, and the contract src/constants/prompts.ts already asks the model for.
    render(<AssistantMessage sessionId="s1" content={'越界在 desktop/src/lib/foo.ts:42'} isStreaming={false} />)
    fireEvent.click(await screen.findByRole('link', { name: 'desktop/src/lib/foo.ts:42' }))
    expect(openPreviewFn).toHaveBeenCalledWith('s1', 'desktop/src/lib/foo.ts', { line: 42 })
  })

  it('opens an inline-code reference through the same route', async () => {
    render(<AssistantMessage sessionId="s1" content={'改 `src/app.ts:7`'} isStreaming={false} />)
    fireEvent.click(await screen.findByRole('link', { name: 'src/app.ts:7' }))
    expect(openPreviewFn).toHaveBeenCalledWith('s1', 'src/app.ts', { line: 7 })
  })

  it('opens a source reference under the explicitly declared project root', async () => {
    render(<AssistantMessage sessionId="s1" content={'项目根目录是 `/other/promo/`：\n- `src/lib/shots.ts:7`'} />)
    fireEvent.click(await screen.findByRole('link', { name: 'src/lib/shots.ts:7' }))
    // The disk was asked about the file the click opens, not the text as written.
    expect(statWorkspaceFiles).toHaveBeenCalledWith('s1', expect.arrayContaining(['/other/promo/src/lib/shots.ts']))
    expect(openPreviewFn).toHaveBeenCalledWith('s1', '/other/promo/src/lib/shots.ts', { line: 7 })
  })

  it('uses the declared root for prose context menus and copy path', async () => {
    render(<AssistantMessage sessionId="s1" content={'项目根目录是 `/other/promo/`：\n- `public/audio/track.wav`'} />)
    fireEvent.contextMenu(await screen.findByRole('link', { name: 'public/audio/track.wav' }))
    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument())
    expect(getTargetsForPath).toHaveBeenCalledWith('/other/promo/public/audio/track.wav')
    fireEvent.click(screen.getByRole('menuitem', { name: 'openWith.copyPath' }))
    expect(copyTextToClipboard).toHaveBeenCalledWith('/other/promo/public/audio/track.wav')
  })

  it.each([undefined, [], ['/work/README.md']])('opens the screenshot audio from both card and prose with checkpoint %j', async (turnChangedFiles) => {
    const content = [
      '`/other/promo/out/movie.mp4`',
      '项目根目录是 `/other/promo/`：',
      '- `out/movie.mp4` — 成片',
      '- `public/audio/track.wav` — 合成音轨',
      '- `README.md` — 说明',
    ].join('\n\n')
    const { container } = render(<AssistantMessage sessionId="s1" content={content} turnChangedFiles={turnChangedFiles} turnOutputEvidence={shellTurn} />)
    expect(container.querySelectorAll('video')).toHaveLength(1)
    expect(container.querySelector('video')).toHaveAttribute('src', 'http://127.0.0.1:4321/local-file/other/promo/out/movie.mp4')
    // The current file route sends reachable media through the workspace preview.
    fireEvent.click((await screen.findByText('track.wav')).closest('button')!)
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', '/other/promo/public/audio/track.wav', {}))
    openPreviewFn.mockClear()
    fireEvent.click(await screen.findByRole('link', { name: 'public/audio/track.wav' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', '/other/promo/public/audio/track.wav', {}))
  })

  it('names and opens the card by the file that exists when the prose could not bound it (#1423)', async () => {
    getWorkspaceTree.mockResolvedValue({
      state: 'ok',
      path: '',
      entries: [{ name: '报告v2.docx', path: '报告v2.docx', isDirectory: false }],
    })
    render(<AssistantMessage sessionId="s1" content={'已生成报告v2.docx'} turnChangedFiles={[]} turnOutputEvidence={shellTurn} />)

    const card = await screen.findByText('报告v2.docx', { selector: 'span' })
    fireEvent.click(card.closest('button')!)

    await waitFor(() => expect(openPreviewFn).toHaveBeenCalledWith('s1', '报告v2.docx', {}))
  })

  it('shows a card for a CJK-and-extension name only once it is on disk, and links neither', async () => {
    getWorkspaceTree.mockResolvedValue({
      state: 'ok',
      path: '',
      entries: [{ name: '开题报告.docx', path: '开题报告.docx', isDirectory: false }],
    })
    render(<AssistantMessage sessionId="s1" content={'已生成 开题报告.docx。只支持后缀为.docx的文件'} turnChangedFiles={[]} turnOutputEvidence={shellTurn} />)

    expect(await screen.findByText('开题报告.docx', { selector: 'span' })).toBeInTheDocument()
    expect(screen.queryByText(/后缀为\.docx/, { selector: 'span' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /docx/ })).not.toBeInTheDocument()
  })

  it('keeps prose and card destinations equal when the project root is stated later', async () => {
    render(<AssistantMessage sessionId="s1" content={'`track.wav`\n\n项目根目录是 `/other/promo/`'} turnOutputEvidence={shellTurn} />)
    fireEvent.click(await screen.findByRole('link', { name: 'track.wav' }))
    await waitFor(() => expect(openPreviewFn).toHaveBeenLastCalledWith('s1', '/other/promo/track.wav', {}))
    openPreviewFn.mockClear()
    fireEvent.click((await screen.findByText('track.wav', { selector: 'span' })).closest('button')!)
    await waitFor(() => expect(openPreviewFn).toHaveBeenLastCalledWith('s1', '/other/promo/track.wav', {}))
  })

  describe('a reply that only quotes file names', () => {
    // Summarising commits, the reply quoted the names from their messages. The
    // turn ran only `git log`, yet three Word cards appeared and opened "file not
    // found" — read by the user as the agent having made Word documents.
    const content = '正文和行内代码里的 `开题报告2.docx`、`D:/资料/测试文档1.docx` 被截成 1.docx 的问题'

    it('shows neither a card nor a link when the turn wrote nothing and the files are nowhere', async () => {
      statWorkspaceFiles.mockImplementation(nothingOnDisk)
      render(<AssistantMessage
        sessionId="s1"
        content={content}
        turnChangedFiles={[]}
        turnOutputEvidence={{ unlistedWrites: false, startedAt: Date.now() }}
      />)

      await waitFor(() => expect(statWorkspaceFiles).toHaveBeenCalled())
      await new Promise((resolve) => setTimeout(resolve, 20))
      // The names stay readable as the code they were written as.
      expect(screen.getByText('开题报告2.docx', { selector: 'code' })).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: '开题报告2.docx' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'D:/资料/测试文档1.docx' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: '1.docx' })).not.toBeInTheDocument()
      expect(screen.queryByText('开题报告2.docx', { selector: 'span' })).not.toBeInTheDocument()
      expect(screen.queryByText('测试文档1.docx', { selector: 'span' })).not.toBeInTheDocument()
      expect(screen.queryByText('1.docx', { selector: 'span' })).not.toBeInTheDocument()
      // Only the prose links asked; the card decision needed no disk at all.
      expect(statWorkspaceFiles.mock.calls.flatMap(([, paths]) => paths).sort())
        .toEqual(['1.docx', 'D:/资料/测试文档1.docx', '开题报告2.docx'])
    })

    it('waits for the checkpoint instead of showing a card it may then take back', async () => {
      const { rerender } = render(<AssistantMessage sessionId="s1" content={'报告已生成：`out/report.docx`'} />)

      // The prose link may confirm its file meanwhile; the card still waits.
      expect(await screen.findByRole('link', { name: 'out/report.docx' })).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.queryByText('report.docx', { selector: 'span' })).not.toBeInTheDocument()

      rerender(<AssistantMessage
        sessionId="s1"
        content={'报告已生成：`out/report.docx`'}
        turnChangedFiles={[]}
        turnOutputEvidence={{ unlistedWrites: true, startedAt: Date.now() - 1_000 }}
      />)
      expect(await screen.findByText('report.docx', { selector: 'span' })).toBeInTheDocument()
      expect(statWorkspaceFiles).toHaveBeenCalledWith('s1', ['out/report.docx'])
    })

    it('shows no card for files that predate a turn that also ran a shell command', async () => {
      const startedAt = Date.now()
      statWorkspaceFiles.mockImplementation(async (_sessionId: string, paths: string[]) => ({
        files: paths.map((path) => path === '开题报告2.docx'
          ? { path, state: 'file' as const, mtimeMs: startedAt - 86_400_000 }
          : { path, state: 'missing' as const }),
      }))
      render(<AssistantMessage
        sessionId="s1"
        content={content}
        turnChangedFiles={[]}
        turnOutputEvidence={{ unlistedWrites: true, startedAt }}
      />)

      await waitFor(() => expect(statWorkspaceFiles).toHaveBeenCalled())
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.queryByText('开题报告2.docx', { selector: 'span' })).not.toBeInTheDocument()
      expect(screen.queryByText('1.docx', { selector: 'span' })).not.toBeInTheDocument()
    })
  })

  describe('a reference guessed from code or prose', () => {
    it('links only once the file is known to exist', async () => {
      statWorkspaceFiles.mockImplementation(async (_sessionId: string, paths: string[]) => ({
        files: paths.map((path) => path === 'src/app.ts'
          ? { path, state: 'file' as const, mtimeMs: 0 }
          : { path, state: 'missing' as const }),
      }))
      render(<AssistantMessage sessionId="s1" content={'改了 `src/app.ts:7`，`docs/gone.md` 已删除'} />)

      // Plain code until the disk answers, so nothing looks openable on a guess.
      expect(screen.queryByRole('link')).not.toBeInTheDocument()
      expect(screen.getByText('src/app.ts:7', { selector: 'code' })).toBeInTheDocument()

      expect(await screen.findByRole('link', { name: 'src/app.ts:7' })).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'docs/gone.md' })).not.toBeInTheDocument()
      expect(screen.getByText('docs/gone.md', { selector: 'code' })).toBeInTheDocument()
      expect(statWorkspaceFiles).toHaveBeenCalledTimes(1)
    })

    it('keeps a link the reply wrote in Markdown, whether or not the file is there', async () => {
      statWorkspaceFiles.mockImplementation(nothingOnDisk)
      render(<AssistantMessage sessionId="s1" content={'见 [说明](docs/gone.md)'} />)

      expect(screen.getByRole('link', { name: '说明' })).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.getByRole('link', { name: '说明' })).toBeInTheDocument()
    })

    it('answers a remounted message from memory, without a plain-code flash', async () => {
      const first = render(<AssistantMessage sessionId="s1" content={'改了 `src/app.ts:7`'} />)
      await first.findByRole('link', { name: 'src/app.ts:7' })
      first.unmount()

      render(<AssistantMessage sessionId="s1" content={'改了 `src/app.ts:7`'} />)

      expect(screen.getByRole('link', { name: 'src/app.ts:7' })).toBeInTheDocument()
      expect(statWorkspaceFiles).toHaveBeenCalledTimes(1)
    })

    it('keeps the links when the disk cannot be asked', async () => {
      statWorkspaceFiles.mockRejectedValue(new Error('offline'))
      render(<AssistantMessage sessionId="s1" content={'改了 `src/app.ts:7`'} />)

      expect(await screen.findByRole('link', { name: 'src/app.ts:7' })).toBeInTheDocument()
    })

    it('does not ask the workspace about a home-relative path it would misread', () => {
      render(<AssistantMessage sessionId="s1" content={'笔记在 `~/notes/plan.md`'} />)

      expect(screen.getByRole('link', { name: '~/notes/plan.md' })).toBeInTheDocument()
      expect(statWorkspaceFiles).not.toHaveBeenCalled()
    })
  })

  it('does not linkify a bare path mid-stream', () => {
    render(<AssistantMessage sessionId="s1" content={'越界在 desktop/src/lib/foo.ts:42'} isStreaming />)
    expect(screen.queryByRole('link', { name: 'desktop/src/lib/foo.ts:42' })).toBeNull()
  })

  it('reports an unsupported Markdown file outside accessible roots without offering to open it', async () => {
    statWorkspaceFiles.mockResolvedValueOnce({ files: [{ path: '/work/reports/data.parquet', state: 'unavailable' }] })
    render(<AssistantMessage sessionId="s1" content="[dataset](reports/data.parquet)" />)
    render(<ToastContainer />)
    fireEvent.contextMenu(screen.getByRole('link', { name: 'dataset' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('workspace.document.unsupported')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(getTargetsForPath).not.toHaveBeenCalled()
    expect(getWorkspaceFile).not.toHaveBeenCalled()
    expect(openTargetFn).not.toHaveBeenCalled()
    expect(openPath).not.toHaveBeenCalled()
    expect(openBrowser).not.toHaveBeenCalled()
    expect(openPreviewFn).not.toHaveBeenCalled()
    expect(showItemInFolder).not.toHaveBeenCalled()
    expect(copyTextToClipboard).not.toHaveBeenCalled()
  })

  describe('file actions without a preview', () => {
    const content = '[dataset](reports/data.parquet)'
    const path = '/work/reports/data.parquet'
    const link = () => screen.getByRole('link', { name: 'dataset' })
    const item = (name: string) => screen.findByRole('menuitem', { name })

    afterEach(() => {
      expect(getTargetsForPath).not.toHaveBeenCalled()
      expect(getWorkspaceFile).not.toHaveBeenCalled()
      expect(openTargetFn).not.toHaveBeenCalled()
      expect(openPath).not.toHaveBeenCalled()
      expect(openBrowser).not.toHaveBeenCalled()
      expect(openPreviewFn).not.toHaveBeenCalled()
    })

    it.each([
      [content, path],
      ['[dataset](file:///work/My%20data.parquet#L2)', '/work/My data.parquet'],
      ['[dataset](C:/work/setup.exe)', 'C:/work/setup.exe'],
      ['输出目录：`/work/QA%20root`\n[dataset](literal%2520name.parquet:4:2)', '/work/QA%20root/literal%20name.parquet'],
    ])('copies and reveals only the confirmed path of %s', async (markdown, expected) => {
      render(<AssistantMessage sessionId="s1" content={markdown} />)
      fireEvent.click(link())
      expect(statWorkspaceFiles).not.toHaveBeenCalled()
      fireEvent.contextMenu(link())
      const items = await screen.findAllByRole('menuitem')
      expect(items.map(button => button.textContent)).toEqual(['openWith.copyPath', 'openWith.revealIn.default'])
      expect(statWorkspaceFiles.mock.calls[0]?.slice(0, 2)).toEqual(['s1', [expected]])
      expect(showItemInFolder).not.toHaveBeenCalled()
      expect(copyTextToClipboard).not.toHaveBeenCalled()
      fireEvent.click(items[0]!)
      await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(expected))
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.revealIn.default'))
      await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith(expected))
      expect(useUIStore.getState().toasts).toEqual([])
    })

    it.each([{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }, { key: 'Enter' }])('opens from $key and returns focus on Escape', async keys => {
      render(<AssistantMessage sessionId="s1" content={content} />)
      link().focus()
      expect(fireEvent.keyDown(link(), keys)).toBe(false)
      const copy = await item('openWith.copyPath')
      await waitFor(() => expect(copy).toHaveFocus())
      fireEvent.keyDown(copy, { key: 'ArrowDown' })
      const reveal = await item('openWith.revealIn.default')
      expect(reveal).toHaveFocus()
      fireEvent.keyDown(reveal, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(link()).toHaveFocus()
      expect(showItemInFolder).not.toHaveBeenCalled()
    })

    it('copies a confirmed remote path without exposing a local file manager', async () => {
      serverUrl.mockReturnValue('https://remote.example')
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      const copy = await item('openWith.copyPath')
      expect(screen.getAllByRole('menuitem')).toHaveLength(1)
      fireEvent.click(copy)
      await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(path))
      expect(showItemInFolder).not.toHaveBeenCalled()
    })

    it('does not probe the local workspace for a desktop switched to a remote host', async () => {
      hostStatus.mockResolvedValue({ connection: { activeId: 'remote', generation: 2 } })
      render(<AssistantMessage sessionId="s1" content={content} />)
      await act(async () => { fireEvent.contextMenu(link()) })
      expect(hostStatus).toHaveBeenCalledWith({ action: 'status' })
      expect(statWorkspaceFiles).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('drops a confirmed file if the host changes during lookup', async () => {
      hostStatus.mockResolvedValueOnce({ connection: { activeId: 'local', generation: 1 } })
        .mockResolvedValue({ connection: { activeId: 'remote', generation: 2 } })
      render(<AssistantMessage sessionId="s1" content={content} />)
      await act(async () => { fireEvent.contextMenu(link()) })
      expect(statWorkspaceFiles).toHaveBeenCalledOnce()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(useUIStore.getState().toasts).toEqual([])
    })

    it('checks access again before revealing a file that may have been replaced', async () => {
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      const reveal = await item('openWith.revealIn.default')
      statWorkspaceFiles.mockResolvedValueOnce({ files: [{ path, state: 'unavailable' }] })
      await act(async () => { fireEvent.click(reveal) })
      expect(showItemInFolder).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toHaveLength(1)
    })

    it.each([
      ['s2', content],
      ['s1', '输出目录：`//server/share`\n' + content],
      ['s1', '[dataset](reports/%2E%2E/escape.parquet)'],
      ['s1', '[dataset](reports/%00name.parquet)'],
      ['s1', '[dataset](//server/share/data.parquet)'],
      ['s1', '[dataset](file://server/share/data.parquet)'],
      ['s1', '[dataset](javascript:run.exe)'],
    ])('does not probe unresolved or unsafe links in %s for %s', async (sessionId, markdown) => {
      render(<AssistantMessage sessionId={sessionId} content={markdown} />)
      await act(async () => { fireEvent.contextMenu(screen.getByText('dataset')) })
      expect(statWorkspaceFiles).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('ignores an old menu after switching hosts and back while selecting reveal', async () => {
      const local = { activeId: 'local', generation: 1 }
      hostStatus.mockResolvedValue({ connection: local })
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      const reveal = await item('openWith.revealIn.default')
      hostStatus.mockResolvedValue({ connection: { ...local, generation: 3 } })
      await act(async () => { fireEvent.click(reveal) })
      expect(showItemInFolder).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toEqual([])
    })

    function delayNextStat() {
      let finish!: () => void
      statWorkspaceFiles.mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve({ files: [{ path, state: 'file' }] })
      }))
      return finish
    }

    it.each(['session', 'connection', 'Escape', 'scroll', 'resize', 'hidden panel'])('cancels a pending stat on %s', async change => {
      const finish = delayNextStat()
      const view = render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      await waitFor(() => expect(statWorkspaceFiles).toHaveBeenCalledOnce())
      if (change === 'session') view.rerender(<AssistantMessage sessionId="s2" content={content} />)
      if (change === 'connection') endConnection()
      if (change === 'Escape') fireEvent.keyDown(link(), { key: 'Escape' })
      if (change === 'scroll') fireEvent.scroll(view.container)
      if (change === 'resize') fireEvent.resize(window)
      if (change === 'hidden panel') await act(async () => { view.container.classList.add('hidden') })
      expect(statWorkspaceFiles.mock.calls[0]?.[2].aborted).toBe(true)
      view.container.classList.remove('hidden')
      await act(async () => { finish() })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(useUIStore.getState().toasts).toEqual([])
    })

    it('dismisses the portal while its panel is retained and requires a fresh menu on return', async () => {
      const { container } = render(<AssistantMessage sessionId="s1" content={content} />)
      const trigger = link()
      fireEvent.contextMenu(trigger)
      await item('openWith.copyPath')
      await act(async () => { container.setAttribute('aria-hidden', 'true') })
      expect(screen.queryByRole('menu')).toBeNull()
      await act(async () => { fireEvent.contextMenu(trigger) })
      expect(statWorkspaceFiles).toHaveBeenCalledOnce()
      container.removeAttribute('aria-hidden')
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.contextMenu(trigger)
      fireEvent.click(await item('openWith.copyPath'))
      await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(path))
    })

    it('dismisses the portal when the rendered link is removed', async () => {
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      await item('openWith.copyPath')
      await act(async () => { link().remove() })
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('rechecks the panel on selection before the visibility observer runs', async () => {
      hostStatus.mockResolvedValue({ connection: { activeId: 'local', generation: 1 } })
      const { container } = render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      const copy = await item('openWith.copyPath')
      hostStatus.mockClear()
      container.setAttribute('inert', '')
      fireEvent.click(copy)
      await act(async () => { container.removeAttribute('inert') })
      expect(hostStatus).not.toHaveBeenCalled()
      expect(copyTextToClipboard).not.toHaveBeenCalled()
    })

    it.each(['hide and return', 'unmount'])('cancels the reveal recheck on %s', async change => {
      const view = render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      const reveal = await item('openWith.revealIn.default')
      const finish = delayNextStat()
      await act(async () => { fireEvent.click(reveal) })
      const signal = statWorkspaceFiles.mock.calls[1]?.[2]
      expect(signal.aborted).toBe(false)
      if (change === 'unmount') view.unmount()
      else await act(async () => {
        view.container.hidden = true
        view.container.hidden = false
      })
      expect(signal.aborted).toBe(true)
      await act(async () => { finish() })
      expect(showItemInFolder).not.toHaveBeenCalled()
      expect(useUIStore.getState().toasts).toEqual([])
    })

    it.each(['switch', 'close'])('invalidates a pending side-chat copy on host tab %s even after return', async change => {
      const { activeTabId, tabs } = useTabStore.getState()
      const status = { connection: { activeId: 'local', generation: 1 } }
      hostStatus.mockResolvedValue(status)
      const parent = { sessionId: 'parent', title: 'Parent', type: 'session', status: 'idle' } as const
      useTabStore.setState({ activeTabId: parent.sessionId, tabs: [parent] })
      try {
        render(<section data-side-chat-id="s1"><AssistantMessage sessionId="s1" content={content} /></section>)
        fireEvent.contextMenu(link())
        const copy = await item('openWith.copyPath')
        let finish!: () => void
        hostStatus.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(status) }))
        fireEvent.click(copy)
        act(() => {
          if (change === 'close') useTabStore.setState({ tabs: [] })
          else useTabStore.setState({ activeTabId: null })
          useTabStore.setState({ activeTabId: parent.sessionId, tabs: [parent] })
        })
        await act(async () => { finish() })
        expect(copyTextToClipboard).not.toHaveBeenCalled()
        fireEvent.contextMenu(link())
        fireEvent.click(await item('openWith.copyPath'))
        await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(path))
      } finally {
        useTabStore.setState({ activeTabId, tabs })
      }
    })

    it('dismisses an open menu on session change', async () => {
      const view = render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      await item('openWith.copyPath')
      view.rerender(<AssistantMessage sessionId="s2" content={content} />)
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('dismisses an open menu on disconnect and accepts a new lookup', async () => {
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      await item('openWith.copyPath')
      act(() => { endConnection() })
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.copyPath'))
      await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(path))
    })

    it('checks again on retry after a failed lookup or missing file', async () => {
      statWorkspaceFiles.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(nothingOnDisk)
      render(<AssistantMessage sessionId="s1" content={content} />)
      for (const count of [1, 2]) {
        fireEvent.contextMenu(link())
        await waitFor(() => expect(useUIStore.getState().toasts).toHaveLength(count))
        expect(screen.queryByRole('menu')).toBeNull()
      }
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.copyPath'))
      await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(path))
    })

    it('reports clipboard and file manager failures and allows another attempt', async () => {
      copyTextToClipboard.mockResolvedValueOnce(false)
      showItemInFolder.mockRejectedValueOnce(new Error('removed'))
      render(<AssistantMessage sessionId="s1" content={content} />)
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.copyPath'))
      await waitFor(() => expect(useUIStore.getState().toasts[0]?.message).toBe('common.copyFailed'))
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.revealIn.default'))
      await waitFor(() => expect(useUIStore.getState().toasts[1]?.message).toContain('data.parquet'))
      fireEvent.contextMenu(link())
      fireEvent.click(await item('openWith.revealIn.default'))
      await waitFor(() => expect(showItemInFolder).toHaveBeenCalledTimes(2))
    })
  })

  it('offers the open-with menu on right-click, including the copy entries', async () => {
    render(<AssistantMessage sessionId="s1" content={'见 src/app.ts:42'} isStreaming={false} />)
    fireEvent.contextMenu(await screen.findByRole('link', { name: 'src/app.ts:42' }))

    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument())
    const labels = screen.getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels).toContain('openWith.openInTarget:VS Code')
    expect(labels).toContain('openWith.revealIn.darwin')
    expect(labels).toContain('openWith.copyPath')
    expect(labels).toContain('openWith.copyFileContent')
  })

  it('copies the absolute path, resolved against the session workdir', async () => {
    render(<AssistantMessage sessionId="s1" content={'见 src/app.ts:42'} isStreaming={false} />)
    fireEvent.contextMenu(await screen.findByRole('link', { name: 'src/app.ts:42' }))

    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('menuitem', { name: 'openWith.copyPath' }))
    expect(copyTextToClipboard).toHaveBeenCalledWith('/work/src/app.ts')
  })

  it('copies file contents by reading the path without its line suffix', async () => {
    render(<AssistantMessage sessionId="s1" content={'见 src/app.ts:42'} isStreaming={false} />)
    fireEvent.contextMenu(await screen.findByRole('link', { name: 'src/app.ts:42' }))

    await waitFor(() => expect(screen.getByRole('menu')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('menuitem', { name: 'openWith.copyFileContent' }))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith('file body'))
    expect(getWorkspaceFile).toHaveBeenCalledWith('s1', 'src/app.ts')
  })

  it('leaves the native context menu alone when the target is not a reference', () => {
    render(<AssistantMessage sessionId="s1" content={'普通文字，没有路径'} isStreaming={false} />)
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByText('普通文字，没有路径').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
