import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'
import type { WorkspaceReadFileResult, WorkspaceTreeEntry } from '@/api/sessions'
import { translate } from '@/i18n'
import * as clipboard from '@/lib/clipboard'
import * as workspace from '@/lib/phoneWorkspace'
import { openPhoneWorkspaceFile, openPhoneWorkspaceFiles } from '@/lib/systemFileOpen'
import { workspaceOpen } from '@/lib/workspace/openTarget'
import type { WorkspaceFileTab } from '@/lib/workspace/types'
import { createDefaultSessionState, useChatStore, type PerSessionState } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { formatWorkspaceReferencePrompt, useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { PhoneWorkspaceFiles } from './PhoneWorkspaceFiles'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
const root = '/api/sessions/' + sessionId + '/workspace/'
const tab: WorkspaceFileTab = { kind: 'file', dock: 'side', id: 'files', createdAt: 0, path: '', preview: true }
const path = 'notes/任务 #1%2F.md'
const otherSession = '2e4e33f7-ad4e-4cd4-801e-a724ecb28e37'
const initialTabs = useTabStore.getState()
const initialChat = useChatStore.getState()

beforeEach(() => {
  vi.stubEnv('MODE', 'phone-workspace')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  window.dispatchEvent(new Event('pagehide'))
  useWorkspaceContentStore.getState().clearSession(sessionId)
  useWorkspaceReviewStore.getState().clearSession(sessionId)
  useWorkspaceChatContextStore.getState().clearSession(sessionId)
  useWorkspaceChatContextStore.getState().clearSession(otherSession)
  useWorkspaceStore.getState().clearSession(sessionId)
  useTabStore.setState(initialTabs)
  useChatStore.setState(initialChat, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function receive(event: WorkspaceEvent) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
}

function ActiveFiles({ phone, workDir }: { phone: workspace.PhoneWorkspace; workDir: string }) {
  const active = useWorkspaceStore(state => state.getActiveTab(sessionId, 'side'))
  const layout = useWorkspaceStore(state => state.getSession(sessionId).layout)
  if (layout === 'hidden' || active?.kind !== 'file') return null
  return <PhoneWorkspaceFiles sessionId={sessionId} sessionRoot={workDir} tab={active} phone={phone} />
}

async function setup(
  host: 'local' | 'lan' | 'remote' = 'local',
  tree: Record<string, WorkspaceTreeEntry[]> = {},
  files?: Record<string, Partial<WorkspaceReadFileResult>>,
) {
  const messages: unknown[] = []
  const phone = new workspace.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
  const started = phone.start()
  expect(messages.shift()).toEqual({ type: 'hello' })
  receive({ type: 'welcome', name: 'Device', projectRoot: host === 'local' ? '/phone' : undefined, remote: host === 'remote' })
  await started
  const subscribe = vi.spyOn(phone, 'onWorkspaceImported')
  vi.spyOn(workspace, 'getPhoneWorkspace').mockReturnValue(phone)
  vi.spyOn(workspace, 'getPhoneTransport').mockReturnValue(phone)
  const status = {
    state: 'ok', isGitRepo: false, workDir: host === 'local' ? '/phone/project' : 'D:/project',
    changedFiles: [
      { path, oldPath: 'notes/old.md', status: 'renamed', additions: 1, deletions: 1 },
      { path: 'gone.ts', status: 'deleted', additions: 0, deletions: 1 },
    ],
  }
  const request = vi.spyOn(phone, 'request').mockImplementation(async (method, url) => {
    const { pathname, searchParams } = new URL(url, 'https://fixture.invalid')
    if (method === 'GET' && pathname === root + 'tree') {
      const directory = searchParams.get('path') ?? ''
      return Response.json({ state: 'ok', path: directory, entries: tree[directory] ?? [] })
    }
    if (method === 'GET' && pathname === root + 'status') return Response.json(status)
    if (method === 'GET' && pathname === root + 'file') {
      const file = searchParams.get('path') ?? ''
      if (files?.[file]) return Response.json({ state: 'ok', path: file, ...files[file] })
    }
    if (method === 'GET' && pathname === root + 'diff') {
      const file = searchParams.get('path')
      const diff = file === path
        ? ['diff --session a/notes/old.md b/' + path, '--- a/notes/old.md', '+++ b/' + path,
          '@@ -1 +1 @@', '-old line', '+new line'].join('\n')
        : '@@ -1 +0,0 @@\n-removed'
      return Response.json({ state: 'ok', path: file, diff })
    }
    throw new Error('Unexpected route: ' + url)
  })
  if (files) {
    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [sessionId, otherSession].map(id => ({ sessionId: id, title: id, type: 'session' as const, status: 'idle' as const })),
    })
    workspaceOpen.file(sessionId, '', { preview: true })
  }
  const view = render(files
    ? <ActiveFiles phone={phone} workDir={status.workDir} />
    : <PhoneWorkspaceFiles sessionId={sessionId} sessionRoot={status.workDir} tab={tab} phone={phone} />)
  return { messages, request, status, tree, subscribe, view, phone }
}

function selectText(start: Node, from: number, end: Node, to: number) {
  const range = document.createRange()
  range.setStart(start, from)
  range.setEnd(end, to)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent(document, new Event('selectionchange'))
}

it('adds a literal tree path to the foreground draft without opening the row or reading the file', async () => {
  const name = '任务 #1%2F.md'
  const { messages, request } = await setup('local', {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }, { name: 'invalid', path: '../invalid', isDirectory: false }],
    notes: [{ name, path, isDirectory: false }],
  }, {})
  const folder = await screen.findByRole('treeitem', { name: 'notes' })
  expect(screen.queryByRole('button', { name: /Add to chat/ })).toBeNull()
  fireEvent.click(folder)
  await screen.findByRole('treeitem', { name })
  const add = screen.getByRole('button', { name: 'Add to chat: ' + path })
  expect(add).toHaveClass('h-11', 'w-11')
  fireEvent.keyDown(add, { key: 'Enter' })
  fireEvent.click(add)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([
    expect.objectContaining({ kind: 'file', path, name, isDirectory: false }),
  ])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'tree?path=notes'])
  expect(messages).toEqual([])
})

function setCliSession(overrides: Partial<PerSessionState> = {}) {
  useChatStore.setState({ sessions: { [sessionId]: {
    ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true,
    nativeAgent: { state: 'available' }, antigravity: { state: 'available' }, ...overrides,
  } } })
}

// Submit through the live editor, stopping at the store before any transport write.
async function submittedAttachments() {
  const { ChatInput } = await import('@/components/chat/ChatInput')
  const sendMessage = vi.fn<typeof initialChat.sendMessage>().mockReturnValue(false)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  setCliSession({ messages: [{ id: 'existing', type: 'assistant_text', content: 'Ready', timestamp: 1 }] })
  useChatStore.setState({ sendMessage })
  await act(async () => { render(<ChatInput compact sessionId={sessionId} />) })
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' }) })
  expect(sendMessage).toHaveBeenCalledOnce()
  expect(sendMessage.mock.calls[0]![0]).toBe(sessionId)
  return sendMessage.mock.calls[0]![2]
}

it.each(['local', 'lan', 'remote'] as const)('adds a directory to its CLI draft without opening or reading it (%s)', async host => {
  setCliSession()
  const name = '任务 %2F.png'
  const directory = 'notes/' + name
  const { request, messages } = await setup(host, {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }],
    notes: [{ name, path: directory, isDirectory: true }, { name: 'invalid', path: 'notes/../other', isDirectory: true }],
  }, {})
  fireEvent.click(await screen.findByRole('treeitem', { name: 'notes' }))
  const row = await screen.findByRole('treeitem', { name })
  expect(screen.queryByRole('treeitem', { name: 'invalid' })).toBeNull()
  const add = within(row).getByRole('button', { name: 'Add to chat: ' + directory })
  expect(add).toHaveClass('h-11', 'w-11')
  fireEvent.keyDown(add, { key: 'Enter' })
  expect(row).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(add)
  const references = useWorkspaceChatContextStore.getState().referencesBySession[sessionId]
  expect(references).toEqual([expect.objectContaining({ kind: 'file', path: directory, name, isDirectory: true })])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'tree?path=notes'])
  expect(messages).toEqual([])
  expect(await submittedAttachments()).toEqual([{ type: 'file', path: directory, name, isDirectory: true }])
})

it('keeps directories that the CLI would parse as another reference browsable only', async () => {
  setCliSession()
  const names = ['docs#draft', 'name"quoted', ' trailing ', 'helper (agent)', 'docs @other']
  await setup('local', { '': names.map(name => ({ name, path: name, isDirectory: true })) }, {})
  await screen.findByRole('treeitem', { name: 'docs#draft' })
  expect(screen.getAllByRole('treeitem')).toHaveLength(names.length)
  expect(screen.queryByRole('button', { name: /Add to chat/ })).toBeNull()
  const directory = screen.getByRole('treeitem', { name: 'docs#draft' })
  await act(async () => { fireEvent.click(directory) })
  expect(directory).toHaveAttribute('aria-expanded', 'true')
})

it('rechecks the CLI binding, host and active session on a delayed directory tap', async () => {
  const { phone } = await setup('remote', { '': [{ name: 'src', path: 'src', isDirectory: true }] }, {})
  await screen.findByRole('treeitem', { name: 'src' })
  const action = () => screen.queryByRole('button', { name: 'Add to chat: src' })
  for (const state of [
    { nativeAgent: { state: 'active' } }, { antigravity: { state: 'resume' } },
    { connectionState: 'disconnected' }, { awaitingReconnectSync: true }, { isSwitchingProject: true },
  ] satisfies Partial<PerSessionState>[]) {
    act(() => setCliSession(state))
    expect(action()).toBeNull()
  }
  act(() => setCliSession())
  const add = screen.getByRole('button', { name: 'Add to chat: src' })
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(add)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(add)
  useTabStore.setState({ activeTabId: sessionId })
  add.addEventListener('click', () => setCliSession({ antigravity: { state: 'active' } }), { once: true })
  fireEvent.click(add)
  expect(action()).toBeNull()
  expect(screen.getByRole('dialog')).toBeVisible()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[otherSession]).toBeUndefined()
})

it('quotes the latest touch selection, without line numbers or unselected text, and closes only its sheet', async () => {
  const name = 'demo.ts'
  const { request, messages } = await setup('lan', {
    '': [{ name, path: name, isDirectory: false }],
  }, { [name]: { content: 'prefixAlpha\nBeta\nGammaSuffix', language: 'text' } })
  fireEvent.click(await screen.findByRole('treeitem', { name }))
  const code = await screen.findByTestId('workspace-code')
  const first = within(code).getByText('prefixAlpha').firstChild!
  const last = within(code).getByText('GammaSuffix').firstChild!
  selectText(first, 6, first, 11)
  expect(screen.getByRole('button', { name: 'Add to chat' })).toHaveClass('min-h-11')
  window.getSelection()?.removeAllRanges()
  fireEvent(document, new Event('selectionchange'))
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
  selectText(first, 6, last, 5)
  const add = screen.getByRole('button', { name: 'Add to chat' })
  expect(fireEvent.pointerDown(add, { pointerType: 'touch' })).toBe(false)
  fireEvent.click(add)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([
    expect.objectContaining({ kind: 'code-selection', path: name, name, lineStart: 1, lineEnd: 3, quote: 'Alpha\nBeta\nGamma' }),
  ])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(window.getSelection()?.isCollapsed).toBe(true)
  expect(messages).toEqual([])
  expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true)
})

const commentPath = '示例 %2F.ts'
const sourceText = 'prefixAlpha\nBeta\nGammaSuffix\nlast'

async function openCodePreview(host: 'local' | 'lan' | 'remote') {
  setCliSession()
  const size = new TextEncoder().encode(sourceText).byteLength
  const file = { previewType: 'text' as const, content: sourceText, size, readBytes: size, language: 'text' }
  const view = await setup(host, {
    '': [{ name: commentPath, path: commentPath, isDirectory: false }],
  }, { [commentPath]: file, 'other.ts': file })
  fireEvent.click(await screen.findByRole('treeitem', { name: commentPath }))
  await screen.findByTestId('workspace-code')
  return view
}

it.each(['local', 'lan', 'remote'] as const)('comments on full lines after a native long press and moving both handles (%s)', async host => {
  const { messages, request } = await openCodePreview(host)
  const first = screen.getByText('prefixAlpha').firstChild!
  const last = screen.getByText('GammaSuffix').firstChild!
  // WebView selects text on long press. Handle changes do not send mouseup.
  fireEvent.touchStart(first.parentElement!)
  selectText(first, 6, first, 11)
  fireEvent.touchEnd(first.parentElement!)
  const comment = screen.getByRole('button', { name: 'Local comment' })
  expect(comment).toHaveClass('min-h-11')
  selectText(first, 6, last, 5)
  expect(fireEvent.pointerDown(comment, { pointerType: 'touch' })).toBe(false)
  fireEvent.click(comment)
  expect(window.getSelection()?.isCollapsed).toBe(true)
  expect(screen.getByText('Lines 1–3')).toBeVisible()
  const editor = screen.getByRole('textbox', { name: 'Review comment' })
  expect(editor).toHaveFocus()
  const submit = screen.getByRole('button', { name: 'Add comment' })
  expect(submit).toHaveClass('min-h-11')
  expect(submit).toBeDisabled()
  fireEvent.change(editor, { target: { value: '  修改\n这里  ' } })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  fireEvent.click(submit)
  const references = useWorkspaceChatContextStore.getState().referencesBySession[sessionId] ?? []
  const expected = {
    path: commentPath, name: commentPath, lineStart: 1, lineEnd: 3,
    note: '修改\n这里', quote: 'prefixAlpha\nBeta\nGammaSuffix',
  }
  expect(references).toEqual([{ kind: 'code-comment', id: expect.any(String), ...expected }])
  const prompt = formatWorkspaceReferencePrompt(references)
  expect(prompt).toContain(commentPath + ':L1-L3')
  expect(prompt).toContain('Comment: ' + expected.note)
  expect(prompt).toContain(expected.quote)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(messages).toEqual([])
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'], ['GET', root + 'status'], ['GET', root + 'file?' + new URLSearchParams({ path: commentPath })],
  ])
  expect(await submittedAttachments()).toEqual([{ type: 'file', ...expected }])
})

it('cancels a phone line comment without closing the file or carrying a draft to another line', async () => {
  await openCodePreview('local')
  const select = (text: string, nextLine?: string) => {
    const node = screen.getByText(text).firstChild!
    if (nextLine) selectText(node, 0, screen.getByText(nextLine).firstChild!, 0)
    else selectText(node, 0, node, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Local comment' }))
    return screen.getByRole('textbox', { name: 'Review comment' })
  }
  const editor = select('Beta', 'GammaSuffix')
  expect(screen.getByText('Line 2')).toBeVisible()
  fireEvent.change(editor, { target: { value: 'draft' } })
  fireEvent.compositionStart(editor)
  fireEvent.keyDown(editor, { key: 'Escape', isComposing: true })
  expect(editor).toHaveValue('draft')
  fireEvent.compositionEnd(editor)
  fireEvent.keyDown(editor, { key: 'Escape' })
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(select('last')).toHaveValue('')
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  expect(cancel).toHaveClass('min-h-11')
  fireEvent.click(cancel)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByTestId('workspace-code')).toBeVisible()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
})

it('retires a phone comment on file or binding changes and rejects late host and session submissions', async () => {
  const { phone } = await openCodePreview('remote')
  const begin = () => {
    const text = screen.getByText('Beta').firstChild!
    selectText(text, 0, text, 4)
    fireEvent.click(screen.getByRole('button', { name: 'Local comment' }))
    const field = screen.getByRole('textbox', { name: 'Review comment' })
    expect(field).toHaveValue('')
    fireEvent.change(field, { target: { value: 'draft' } })
    return screen.getByRole('button', { name: 'Add comment' })
  }
  const submit = begin()
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(submit)
  useTabStore.setState({ activeTabId: sessionId })
  const retry = begin()
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(retry)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  begin()
  await act(async () => { workspaceOpen.file(sessionId, 'other.ts', { preview: true }) })
  expect(screen.queryByRole('textbox')).toBeNull()
  begin()
  act(() => setCliSession({ antigravity: { state: 'active' } }))
  expect(screen.queryByRole('textbox')).toBeNull()
  const text = screen.getByText('Beta').firstChild!
  selectText(text, 0, text, 4)
  expect(screen.queryByRole('button', { name: 'Local comment' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Add to chat' })).toBeVisible()
  act(() => setCliSession())
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[otherSession]).toBeUndefined()
})

it('takes Markdown text only from the active preview and discards delayed actions after a tab or host switch', async () => {
  setCliSession()
  const name = 'Guide.md'
  const { phone, messages } = await setup('remote', {
    '': [{ name, path: name, isDirectory: false }],
  }, { [name]: { content: '# Title\n\nParagraph' } })
  const row = await screen.findByRole('treeitem', { name })
  const host = vi.mocked(workspace.getPhoneWorkspace)
  fireEvent.click(row)
  const text = (await screen.findByText('Paragraph')).firstChild!
  const file = screen.getByRole('button', { name: 'Add to chat: ' + name })
  const replacement = new workspace.PhoneWorkspace({ postMessage: vi.fn() })
  replacement.connected = true
  host.mockReturnValue(replacement)
  fireEvent.click(file)
  host.mockReturnValue(phone)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  selectText(text, 0, screen.getByRole('button', { name: 'Open file' }), 0)
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
  selectText(text, 0, text, 9)
  expect(screen.queryByRole('button', { name: 'Local comment' })).toBeNull()
  const add = screen.getByRole('button', { name: 'Add to chat' })
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(add)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[otherSession]).toBeUndefined()
  expect(screen.getByRole('dialog')).toBeVisible()
  useTabStore.setState({ activeTabId: sessionId })
  selectText(text, 0, text, 9)
  fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }))
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([
    expect.objectContaining({ kind: 'code-selection', path: name, quote: 'Paragraph', lineStart: 3, lineEnd: 3 }),
  ])
  expect(messages).toEqual([])
})

it.each([{ truncated: true }, { size: 200 }])('keeps partial text labelled as a preview with an explicit copy and the original native file action %j', async metadata => {
  setCliSession()
  const name = 'large.txt'
  const { messages } = await setup('local', {
    '': [{ name, path: name, isDirectory: false }],
  }, { [name]: { content: 'partial', ...metadata } })
  fireEvent.click(await screen.findByRole('treeitem', { name }))
  const text = (await screen.findByText('partial')).firstChild!
  expect(screen.getByText(/Preview truncated/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Copy (Preview)' })).toHaveClass('min-h-11')
  selectText(text, 0, text, 7)
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
  expect(screen.queryByRole('button', { name: /comment/i })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
  expect(messages).toEqual([{ type: 'file', sessionId, path: name }])
})

it('drops the old quote across a failed refresh, a changed path and a stale file response', async () => {
  setCliSession()
  const name = 'a.txt'
  const { request } = await setup('local', {}, {
    [name]: { content: 'before' },
    'b.txt': { content: 'before', path: name },
  })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, name, { preview: true }) })
  const before = screen.getByText('before').firstChild!
  selectText(before, 0, before, 6)
  expect(screen.getByRole('button', { name: 'Add to chat' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Local comment' }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'outdated' } })
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  await screen.findByText(/offline/)
  expect(screen.queryByRole('textbox')).toBeNull()
  const cached = screen.getByText('before').firstChild!
  selectText(cached, 0, cached, 6)
  expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
  expect(screen.queryByRole('button', { name: /comment/i })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add to chat: ' + name })).toBeNull()
  await act(async () => { workspaceOpen.file(sessionId, 'b.txt', { preview: true }) })
  expect(screen.queryByText('before')).toBeNull()
  expect(screen.queryByRole('button', { name: /Add to chat/ })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
})

const picture = '图片 #1%2F.PNG'
const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

it.each([
  ['local', path, { content: 'preview only', truncated: true }],
  ['remote', picture, { previewType: 'image', dataUrl }],
] as const)('references the literal path from a %s preview without attaching preview contents', async (host, file, payload) => {
  const { messages, request } = await setup(host, {}, { [file]: payload })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, file, { preview: true }) })
  const add = screen.getByRole('button', { name: 'Add to chat: ' + file })
  expect(add).toHaveClass('h-11', 'w-11')
  const count = request.mock.calls.length
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(add)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[otherSession]).toBeUndefined()
  useTabStore.setState({ activeTabId: sessionId })
  fireEvent.click(add)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([{
    kind: 'file', name: file.split('/').pop(), path: file, isDirectory: false, id: expect.any(String),
  }])
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request).toHaveBeenCalledTimes(count)
  expect(messages).toEqual([])
})

const checkpointsUrl = '/api/sessions/' + sessionId + '/turn-checkpoints'

it.each(['local', 'lan', 'remote'] as const)('finds just this file’s recorded turns on demand and opens the existing sheet (%s)', async host => {
  const { messages, request, status } = await setup(host, {}, { [path]: { content: 'current file' } })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, path, { preview: true }) })
  expect(request.mock.calls.some(([, url]) => url.includes('turn-checkpoints'))).toBe(false)
  const history = screen.getByRole('button', { name: 'Saved turn checkpoint' })
  expect(history).toHaveClass('h-11', 'w-11')
  const workDir = host === 'local' ? status.workDir : 'd:\\PROJECT'
  const turn = (index: number, file: string, root = workDir) => ({
    target: { targetUserMessageId: 'msg-' + index, userMessageIndex: index, userMessageCount: 6 },
    workDir: root, code: { available: index !== 4, filesChanged: [file] },
  })
  const latest = turn(4, status.workDir + '/' + path)
  request.mockResolvedValueOnce(Response.json({ checkpoints: [
    latest, turn(1, 'other.md'), turn(2, path, workDir + '/subproject'),
    turn(3, '../' + path), turn(0, path), turn(5, path.replace('%2F', '/')), turn(-1, path),
  ] }))
  fireEvent.click(history)
  const recent = await screen.findByRole('button', { name: 'Turn 5' })
  expect(recent).toHaveClass('min-h-11')
  expect(screen.getAllByRole('button', { name: /^Turn / })).toEqual([recent, screen.getByRole('button', { name: 'Turn 1' })])
  expect(screen.getByText('Showing partial changes')).toBeVisible()
  expect(request.mock.lastCall?.slice(0, 2)).toEqual(['GET', checkpointsUrl + '?frozen=true'])
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(recent)
  expect(request.mock.calls.some(([, url]) => url.includes('/diff'))).toBe(false)
  useTabStore.setState({ activeTabId: sessionId })
  request.mockResolvedValueOnce(Response.json({ state: 'ok', path, workDir, target: latest.target, diff: '@@ -0,0 +1 @@\n+recorded text' }))
  fireEvent.click(recent)
  expect(await screen.findByRole('grid')).toHaveTextContent('recorded text')
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Turn changes ' + path)
  expect(request.mock.lastCall?.slice(0, 2)).toEqual(['GET', checkpointsUrl + '/diff?' + new URLSearchParams({
    frozen: 'true', targetUserMessageId: 'msg-4', userMessageIndex: '4', path,
  })])
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.getByRole('button', { name: 'Turn 5' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByText('current file')).toBeVisible()
  expect(request.mock.calls.filter(([, url]) => url.startsWith(checkpointsUrl))).toHaveLength(2)
  expect(request.mock.calls.every(([method, url]) => method === 'GET' && !url.includes('/review') && !url.startsWith(root + 'diff'))).toBe(true)
  expect(messages).toEqual([])
})

it('distinguishes incomplete checkpoints with no readable file from a clean history', async () => {
  const { request, status } = await setup('local', {}, { [path]: { content: 'current file' } })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, path, { preview: true }) })
  request.mockResolvedValueOnce(Response.json({ checkpoints: [{
    target: { targetUserMessageId: 'msg', userMessageIndex: 0 }, workDir: status.workDir,
    code: { available: false, filesChanged: [] },
  }] }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Saved turn checkpoint' })) })
  expect(screen.queryByText('No changes in this comparison')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Session history is incomplete')
  expect(request.mock.calls.some(([, url]) => url.includes('/diff'))).toBe(false)
})

it('cancels a file history lookup on navigation and suppresses stale host actions', async () => {
  const { request, phone } = await setup('remote', {}, { [path]: { content: 'first' }, 'b.md': { content: 'second' } })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, path, { preview: true }) })
  const history = screen.getByRole('button', { name: 'Saved turn checkpoint' })
  const count = request.mock.calls.length
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(history)
  expect(request).toHaveBeenCalledTimes(count)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  request.mockImplementationOnce((_method, _url, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  fireEvent.click(history)
  const signal = request.mock.lastCall![2]
  await act(async () => { workspaceOpen.file(sessionId, 'b.md', { preview: true }) })
  expect(signal.aborted).toBe(true)
  expect(screen.getByText('second')).toBeVisible()
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  fireEvent.click(screen.getByRole('button', { name: 'Saved turn checkpoint' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  request.mockResolvedValueOnce(Response.json({ checkpoints: [] }))
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('No changes in this comparison')).toBeVisible()
  expect(request.mock.calls.filter(([, url]) => url.includes('/diff'))).toHaveLength(0)
})

it('keeps chat images, unsupported tree entries and media with the native session', async () => {
  const paths = ['diagram.svg', 'mobile.apng', 'voice.mp3', '视频 %2F #1.mp4', 'guide.pdf', '报告.docx', '表格.xlsx', 'data.csv']
  const { messages, request } = await setup('local', {
    '': paths.map(name => ({ name, path: name, isDirectory: false })),
  }, {})
  await screen.findByRole('tree')
  openPhoneWorkspaceFile(sessionId, picture)
  for (const name of paths) fireEvent.click(screen.getByRole('treeitem', { name }))
  expect(messages).toEqual([picture, ...paths].map(path => ({ type: 'file', sessionId, path })))
  expect(request).toHaveBeenCalledOnce()
  expect(screen.getByRole('tree')).toBeVisible()
})

it('revalidates an image on reopening and retires its cached pixels when access is withdrawn', async () => {
  const { request, messages } = await setup('remote', {
    '': [{ name: picture, path: picture, isDirectory: false }],
  }, { [picture]: { previewType: 'image', dataUrl } })
  const open = async () => fireEvent.click(await screen.findByRole('treeitem', { name: picture }))
  await open()
  expect(await screen.findByRole('img', { name: picture })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  await screen.findByRole('tree')
  expect(useWorkspaceContentStore.getState().getFile(sessionId, picture)).toBeUndefined()
  let finish: (response: Response) => void = () => { throw new Error('Missing image request') }
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  await open()
  expect(request.mock.lastCall?.[1]).toBe(root + 'file?' + new URLSearchParams({ path: picture }))
  expect(screen.queryByRole('img')).toBeNull()
  await act(async () => finish(new Response(null, { status: 403 })))
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Add to chat: ' + picture })).toBeNull()
  expect(messages).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  expect(await screen.findByRole('img', { name: picture })).toBeVisible()
  expect(fetch).not.toHaveBeenCalled()
})

it('opens an inline workspace image with zoom and native sharing through the original session GET', async () => {
  const { messages, request } = await setup('remote', {
    '': [{ name: picture, path: picture, isDirectory: false }],
  }, { [picture]: { previewType: 'image', dataUrl, mimeType: 'image/png' } })
  fireEvent.click(await screen.findByRole('treeitem', { name: picture }))
  const image = await screen.findByRole('img', { name: picture })
  expect(image).toHaveAttribute('src', dataUrl)
  const zoom = screen.getByRole('button', { name: 'Zoom in' })
  expect(zoom.parentElement).toHaveAttribute('role', 'group')
  expect(zoom.closest('.flex-1.overflow-y-auto')).toHaveClass(
    '[&_[role=group]>button]:min-h-11', '[&_[role=group]>button]:min-w-11',
  )
  expect(messages).toEqual([])
  fireEvent.click(zoom)
  expect(useWorkspaceContentStore.getState().fileViewByKey[sessionId + '::' + picture]?.zoom).toBeGreaterThan(1)
  expect(screen.queryByRole('button', { name: /system app/i })).toBeNull()
  fireEvent.error(image)
  expect(screen.getByText('Image preview is unavailable.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
  expect(messages).toEqual([{ type: 'file', sessionId, path: picture }])
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'], ['GET', root + 'status'], ['GET', root + 'file?' + new URLSearchParams({ path: picture })],
  ])
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { dataUrl: 'https://fixture.invalid/logo.png' },
  { dataUrl: 'blob:fixture' },
  { dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' },
  { dataUrl, truncated: true },
  { dataUrl, path: 'other.png' },
])('retains native access for an unavailable or untrusted image %j', async file => {
  const { messages } = await setup('local', {}, { [picture]: { previewType: 'image', ...file } })
  await screen.findByText('No files')
  await act(async () => { workspaceOpen.file(sessionId, picture, { preview: true }) })
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByText('path' in file ? 'Failed to load workspace data.' : 'Image preview is unavailable.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
  expect(messages).toEqual([{ type: 'file', sessionId, path: picture }])
  expect(fetch).not.toHaveBeenCalled()
})

it('reveals the actual imported copy in a cached collapsed folder even under a stale filter', async () => {
  const { request, tree, messages, subscribe } = await setup('local', {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }],
    notes: [{ name: 'old.md', path: 'notes/old.md', isDirectory: false }],
  })
  const folder = await screen.findByRole('treeitem', { name: 'notes' })
  fireEvent.click(folder)
  await screen.findByText('old.md')
  fireEvent.click(folder)
  expect(screen.queryByText('old.md')).toBeNull()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  const name = '任务 #1%2F (1).md'
  const copy = 'notes/' + name
  tree.notes!.push({ name, path: copy, isDirectory: false })
  act(() => receive({ type: 'workspaceImported', sessionId, path: copy }))
  const selected = await screen.findByRole('treeitem', { name })
  expect(selected).toBeVisible()
  expect(selected).toHaveAttribute('aria-selected', 'true')
  expect(selected).toHaveClass('h-11')
  expect(screen.getByRole('searchbox')).toHaveValue('')
  expect(screen.getByRole('treeitem', { name: 'notes' })).toHaveAttribute('aria-expanded', 'true')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([
    root + 'tree', root + 'tree?path=notes', root + 'tree', root + 'tree?path=notes',
  ])
  fireEvent.click(screen.getByRole('treeitem', { name: 'notes' }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  expect(await screen.findByRole('treeitem', { name: 'notes' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('treeitem', { name })).toBeNull()
  expect(subscribe).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
})

it('reveals a new nested destination absent from the collapsed parent cache', async () => {
  const { tree, request, messages } = await setup('local', {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }],
    notes: [{ name: 'old.txt', path: 'notes/old.txt', isDirectory: false }],
  })
  const folder = await screen.findByRole('treeitem', { name: 'notes' })
  fireEvent.click(folder)
  await screen.findByText('old.txt')
  fireEvent.click(folder)
  const destination = 'notes/子目录 %20'
  const copy = destination + '/new.bin'
  tree.notes!.push({ name: '子目录 %20', path: destination, isDirectory: true })
  tree[destination] = [{ name: 'new.bin', path: copy, isDirectory: false }]
  act(() => receive({ type: 'workspaceImported', sessionId, path: copy }))
  const file = await screen.findByRole('treeitem', { name: 'new.bin' })
  expect(file).toHaveAttribute('aria-selected', 'true')
  expect(file).toHaveAttribute('aria-level', '3')
  fireEvent.click(file)
  expect(messages).toEqual([{ type: 'file', sessionId, path: copy }])
  expect(request.mock.calls.slice(2).map(([, url]) => url)).toEqual([
    root + 'tree', root + 'tree?path=notes', root + 'tree?' + new URLSearchParams({ path: destination }),
  ])
})

it('returns from current changes to verified tree rows for successive imports, with one live subscription', async () => {
  const { tree, request, subscribe, view } = await setup()
  await screen.findByText('No files')
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  await screen.findByRole('button', { name: path + ' diff' })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  for (const name of ['one.txt', 'two.txt']) {
    tree[''] = [...(tree[''] ?? []), { name, path: name, isDirectory: false }]
    act(() => receive({ type: 'workspaceImported', sessionId, path: name }))
    expect(await screen.findByRole('treeitem', { name })).toHaveAttribute('aria-selected', 'true')
  }
  expect(screen.getByRole('treeitem', { name: 'one.txt' })).toHaveAttribute('aria-selected', 'false')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status', root + 'tree', root + 'tree'])
  expect(subscribe).toHaveBeenCalledOnce()
  view.unmount()
  const store = useWorkspaceContentStore.getState()
  store.setTreeView(sessionId, { filter: 'preserve' })
  act(() => receive({ type: 'workspaceImported', sessionId, path: 'after-close.txt' }))
  expect(useWorkspaceContentStore.getState().treeViewBySession[sessionId]?.filter).toBe('preserve')
  expect(useWorkspaceContentStore.getState().getTree(sessionId, '')?.entries).toHaveLength(2)
})

it('ignores another session, an unsafe path and a previous device with the same session id', async () => {
  const { request, tree } = await setup()
  await screen.findByText('No files')
  tree[''] = [{ name: 'hidden.txt', path: 'hidden.txt', isDirectory: false }]
  const imported = { type: 'workspaceImported', sessionId, path: 'hidden.txt' } as const
  act(() => receive({ ...imported, sessionId: '2e4e33f7-ad4e-4cd4-801e-a724ecb28e37' }))
  act(() => receive({ ...imported, path: '../outside.txt' }))
  const other = new workspace.PhoneWorkspace({ postMessage: vi.fn() })
  other.connected = true
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(other)
  act(() => receive(imported))
  expect(request).toHaveBeenCalledOnce()
  expect(screen.queryByRole('treeitem')).toBeNull()
})

it('keeps the file filter clear target at least 44px with room for search text', async () => {
  await setup()
  await screen.findByText('No files')
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: 'old' } })
  const clear = screen.getByRole('button', { name: 'Clear file filter' })
  expect(input.nextElementSibling).toBe(clear)
  expect(screen.getByTestId('workspace-file-tree').parentElement).toHaveClass(
    '[&_input[type=search]+button]:min-h-11', '[&_input[type=search]+button]:min-w-11', '[&_input[type=search]]:pr-12',
  )
  fireEvent.click(clear)
  expect(input).toHaveValue('')
})

it('reads current changes in a plain local project, loading only the selected patch through the session bridge', async () => {
  const { request, messages } = await setup()
  await screen.findByText('No files')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree'])
  const show = screen.getByRole('button', { name: 'Changed files' })
  expect(show).toHaveClass('min-h-11')
  fireEvent.click(show)
  const toggle = await screen.findByRole('button', { name: path + ' diff' })
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Current workspace diff')
  expect(screen.getByText('notes/old.md')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(toggle)
  const patch = await screen.findByRole('grid', { name: path + ' diff' })
  expect(patch).toHaveTextContent('old line')
  expect(patch).toHaveTextContent('new line')
  expect(patch).not.toHaveTextContent('diff --session')
  expect(patch.querySelector('[data-diff-mode="unified"]')).toBeInTheDocument()
  expect(patch.querySelector('[data-row-text="new line"]')).toHaveStyle({ whiteSpace: 'pre-wrap' })
  expect(screen.getByTestId('workspace-diff-scroll')).toHaveClass('[&_[data-diff-gutter-utility-slot]]:hidden')
  expect(screen.queryByRole('button', { name: /stage|discard|undo/i })).toBeNull()
  expect(screen.getByRole('button', { name: 'Open current content of gone.ts' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'gone.ts diff' }))
  expect(await screen.findByRole('grid', { name: 'gone.ts diff' })).toHaveTextContent('removed')
  expect(screen.getAllByRole('grid')).toHaveLength(1)
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'],
    ['GET', root + 'status'],
    ['GET', root + 'diff?' + new URLSearchParams({ path })],
    ['GET', root + 'diff?path=gone.ts'],
  ])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  await screen.findByRole('searchbox')
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  expect(fetch).not.toHaveBeenCalled()
})

it('refreshes the project status and handles a failed read, unavailable comparison and no changes', async () => {
  const { request, status } = await setup()
  await screen.findByText('No files')
  const sheet = within(screen.getByRole('dialog'))
  fireEvent.click(sheet.getByRole('button', { name: 'Changed files' }))
  const change = await sheet.findByRole('button', { name: path + ' diff' })
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(change)
  expect(await sheet.findByRole('alert')).toBeVisible()
  request.mockResolvedValueOnce(Response.json({ state: 'not_git_repo', path }))
  fireEvent.click(sheet.getByRole('button', { name: 'Retry' }))
  expect(await sheet.findByText('Unable to load this comparison.')).toBeVisible()
  expect(sheet.queryByRole('grid')).toBeNull()
  status.changedFiles = []
  fireEvent.click(sheet.getByRole('button', { name: 'Refresh workspace' }))
  expect(await sheet.findByText('No current workspace changes were found.')).toBeVisible()
  expect(sheet.queryByRole('button', { name: path + ' diff' })).toBeNull()
})

it('does not list changes from another root or retain a covered status request', async () => {
  const { request, status } = await setup()
  await screen.findByText('No files')
  status.workDir = '/other'
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/outside the workspace/)
  expect(screen.queryByText(path)).toBeNull()
  request.mockImplementationOnce((_method, _url, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  const signal = request.mock.calls.at(-1)![2]
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'File tree' })) })
  expect(signal.aborted).toBe(true)
  expect(screen.getByRole('searchbox')).toBeVisible()
})

it('flags unsafe status paths, keeps valid siblings available and clears them if refresh fails', async () => {
  const { status, request } = await setup()
  await screen.findByText('No files')
  status.changedFiles.push({ path: '../outside.md', status: 'modified', additions: 1, deletions: 0 })
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('button', { name: path + ' diff' })).toBeVisible()
  expect(screen.queryByText('../outside.md')).toBeNull()
  expect(screen.getByRole('alert')).toBeVisible()
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status', root + 'status'])
})

const nativeFiles = { name: translate('en', 'workspace.allFiles') }

it('keeps the paired native files action', async () => {
  // A restored sheet without a foreground conversation can still use the native picker.
  const { messages, request } = await setup('lan')
  await screen.findByText('No files')
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree'])
  fireEvent.click(screen.getByRole('button', nativeFiles))
  expect(messages).toEqual([{ type: 'files', sessionId }])
})

it.each(['lan', 'remote'] as const)('keeps the paired native files action and reads changes only on demand (%s)', async host => {
  const { messages, subscribe, request, status } = await setup(host, {}, {})
  await screen.findByText('No files')
  expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  expect(messages).toEqual([])
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree'])
  status.isGitRepo = true
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  const compare = await screen.findByRole('button', { name: path + ' diff' })
  expect(compare).toHaveClass('min-h-11', 'min-w-11')
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Open current content of gone.ts' })).toBeDisabled()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', nativeFiles))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  fireEvent.click(compare)
  expect(await screen.findByRole('grid', { name: path + ' diff' })).toHaveTextContent('new line')
  expect(screen.queryByRole('button', { name: /stage|discard|undo|import/i })).toBeNull()
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'],
    ['GET', root + 'status'],
    ['GET', root + 'diff?' + new URLSearchParams({ path })],
  ])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  expect(await screen.findByRole('searchbox')).toBeVisible()
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  expect(messages).toHaveLength(1)
  expect(subscribe).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps paired sharing bound to the selected file and returns to the same tree', async () => {
  const name = 'code #1%2F.ts'
  const { messages, phone } = await setup('lan', {
    '': [{ name, path: name, isDirectory: false }],
  }, { [name]: { content: 'const value = 1' } })
  fireEvent.click(await screen.findByRole('treeitem', { name }))
  await screen.findByTestId('workspace-code')
  const share = screen.getByRole('button', { name: 'Open file' })
  expect(share).toHaveClass('min-h-11')
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(share)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  expect(messages).toEqual([])
  fireEvent.click(share)
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  expect(await screen.findByRole('treeitem', { name })).toBeVisible()
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  expect(messages).toEqual([{ type: 'file', sessionId, path: name }])
})

it.each([204, 403, 200])('keeps a paired tree read failure retryable with an explicit native fallback (%i)', async code => {
  const { messages, request } = await setup('remote', {}, {})
  await screen.findByText('No files')
  request.mockResolvedValueOnce(code === 200
    ? Response.json({ state: 'ok', path: '' })
    : new Response(null, { status: code }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' })) })
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to read directory')
  expect(screen.queryByText('No files')).toBeNull()
  const fallback = within(screen.getByTestId('workspace-file-tree')).getByRole('button', nativeFiles)
  expect(fallback).toHaveClass('min-h-11')
  expect(messages).toEqual([])
  fireEvent.click(fallback)
  expect(messages).toEqual([{ type: 'files', sessionId }])
  fireEvent.click(screen.getByRole('button', { name: 'Retry: Project root' }))
  await screen.findByText('No files')
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'tree', root + 'tree'])
})

it('offers the paired fallback only while a folder or search fails and retires stale host taps', async () => {
  const { messages, request, phone } = await setup('lan', {
    '': [{ name: 'src', path: 'src', isDirectory: true }],
  }, {})
  const folder = await screen.findByRole('treeitem', { name: 'src' })
  request.mockResolvedValueOnce(Response.json({ state: 'missing', path: 'src', entries: [] }))
  fireEvent.click(folder)
  expect(await screen.findByRole('alert')).toHaveTextContent('Directory not found')
  const fallback = screen.getByRole('button', nativeFiles)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(fallback)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  expect(messages).toEqual([])
  fireEvent.click(folder)
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  request.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'readme' } })
  fireEvent.click(await screen.findByRole('button', nativeFiles))
  expect(screen.getByRole('alert')).toBeVisible()
  expect(messages).toEqual([{ type: 'files', sessionId }])
  fireEvent.click(screen.getByRole('button', { name: 'Clear file filter' }))
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  expect(screen.getByRole('treeitem', { name: 'src' })).toBeVisible()
})

it('hides changes for a restored legacy session outside the paired bridge routes', async () => {
  const { phone, view, request, subscribe, messages } = await setup('lan')
  await screen.findByText('No files')
  view.rerender(<PhoneWorkspaceFiles sessionId="old-session" tab={tab} phone={phone} />)
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(/outside the workspace/)
  useTabStore.setState({
    activeTabId: 'old-session',
    tabs: [{ sessionId: 'old-session', title: 'Old', type: 'session', status: 'idle' }],
  })
  openPhoneWorkspaceFiles('old-session')
  expect(messages).toEqual([{ type: 'files', sessionId: 'old-session' }])
  expect(request).toHaveBeenCalledOnce()
  expect(subscribe).not.toHaveBeenCalled()
})

const reviewUrl = '/api/sessions/' + sessionId + '/review'
const oldPath = 'notes/old %2F.md'
const reviewFile = {
  path, oldPath, status: 'renamed', additions: 1, deletions: 1,
  staged: true, unstaged: true, conflicted: false, binary: false,
}

async function pairedReview(host: 'lan' | 'remote') {
  const view = await setup(host, {}, { [path]: { content: 'working copy' } })
  await screen.findByText('No files')
  const { request } = view
  const original = request.getMockImplementation()!
  const fixture = {
    revision: 'one',
    files: [reviewFile, { ...reviewFile, path: 'deleted.ts', oldPath: undefined, status: 'deleted' }],
    diff: {} as Record<string, unknown>,
  }
  request.mockImplementation(async (method, url, ...args) => {
    if (!url.startsWith(reviewUrl)) return original(method, url, ...args)
    if (method !== 'GET') throw new Error('Unexpected Git write')
    const { pathname, searchParams } = new URL(url, 'https://fixture.invalid')
    const kind = searchParams.get('source')
    const source = kind === 'commit' ? { kind, commit: '153ca83' + 'c'.repeat(33), resolvedBase: 'b'.repeat(40) }
      : kind === 'branch' ? { kind, baseRef: searchParams.get('baseRef'), resolvedBase: 'b'.repeat(40) }
        : { kind }
    const version = { state: 'ok', source, snapshot: 'same-index', viewRevision: fixture.revision }
    if (pathname === reviewUrl + '/revision') return Response.json(version)
    if (pathname === reviewUrl + '/diff') return Response.json({
      ...version, path: searchParams.get('path'), oldPath: searchParams.get('oldPath') ?? undefined,
      diff: '@@ -1 +1 @@\n-old text\n+' + kind + ' ' + fixture.revision, ...fixture.diff,
    })
    if (pathname !== reviewUrl) throw new Error('Unexpected Git endpoint')
    return Response.json({
      ...version, readOnly: false, files: fixture.files, untracked: [],
      totals: { files: fixture.files.length, additions: 2, deletions: 2 },
      git: { state: 'ok', headSha: 'a'.repeat(40), revision: fixture.revision, branch: 'topic/mobile', repository: 'org/repo' },
    })
  })
  const enter = screen.getByRole('button', { name: 'Review' })
  const urls = () => request.mock.calls.map(([, url]) => url).filter(url => url.startsWith(reviewUrl))
  expect(urls()).toEqual([])
  return { ...view, fixture, enter, urls }
}

it.each(['lan', 'remote'] as const)('opens a read-only Git review from paired files and revalidates the visible patch (%s)', async host => {
  const { enter, request, fixture, urls, messages } = await pairedReview(host)
  const files = useWorkspaceStore.getState().getActiveTab(sessionId, 'side')
  expect(enter).toHaveClass('min-h-11')
  fireEvent.click(enter)
  const toggle = await screen.findByRole('button', { name: path + ' diff' })
  expect(toggle).toHaveClass('min-h-11')
  expect(screen.getByText('topic/mobile')).toBeVisible()
  expect(screen.getByText('aaaaaaaaaa')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Check PR and CI' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Open current content of deleted.ts' })).toBeNull()
  expect(screen.queryByTestId('workspace-review-bulk-bar')).toBeNull()
  expect(screen.queryByRole('grid')).toBeNull()
  expect(urls()).toEqual([reviewUrl + '?source=unstaged', reviewUrl + '/revision?source=unstaged'])
  fireEvent.click(toggle)
  const patchUrl = reviewUrl + '/diff?' + new URLSearchParams({ source: 'unstaged', path, oldPath })
  expect(await screen.findByRole('grid')).toHaveTextContent('unstaged one')
  expect(urls().slice(-1)).toEqual([patchUrl])
  expect(screen.getByTestId('workspace-diff-content')).toHaveClass('w-full')
  expect(screen.queryByRole('button', { name: /^(?:Unstage|Stage|Discard|Comment on) / })).toBeNull()
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(urls().filter(url => url === patchUrl)).toHaveLength(1)
  fixture.revision = 'two'
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(screen.getByRole('grid')).toHaveTextContent('unstaged two')
  expect(urls().slice(-3)).toEqual([reviewUrl + '/revision?source=unstaged', reviewUrl + '?source=unstaged', patchUrl])
  expect(request.mock.calls.every(([method, url]) => method === 'GET' && (url === root + 'tree' || url.startsWith(reviewUrl)))).toBe(true)
  expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toBe(files)
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByRole('searchbox')).toHaveAccessibleName('Filter files…')
  const count = urls().length
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(urls()).toHaveLength(count)
  expect(screen.queryByRole('button', nativeFiles)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  await screen.findByRole('button', { name: path + ' diff' })
  fireEvent.click(screen.getByRole('button', nativeFiles))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['lan', 'remote'] as const)('copies literal paired Git paths and reports the clipboard result without opening a patch (%s)', async host => {
  const { enter, urls, messages } = await pairedReview(host)
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard')
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }))
  const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  fireEvent.click(enter)
  const renamed = within(await screen.findByTestId('workspace-review-section-' + path))
  const button = renamed.getByRole('button', { name: 'Copy path' })
  expect(button).toHaveClass('h-11', 'w-11')
  const requests = urls()
  await act(async () => { fireEvent.click(button) })
  expect(copy).toHaveBeenCalledExactlyOnceWith(path)
  expect(writeText).toHaveBeenCalledExactlyOnceWith(path)
  expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: 'Copied' })
  const deleted = within(screen.getByTestId('workspace-review-section-deleted.ts'))
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: undefined } }))
  const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
  const fallback = vi.fn().mockReturnValue(false)
  Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback })
  try {
    await act(async () => { fireEvent.click(deleted.getByRole('button', { name: 'Copy path' })) })
  } finally {
    if (original) Object.defineProperty(document, 'execCommand', original)
    else Reflect.deleteProperty(document, 'execCommand')
  }
  expect(fallback).toHaveBeenCalledExactlyOnceWith('copy')
  expect(copy).toHaveBeenLastCalledWith('deleted.ts')
  expect(toast).toHaveBeenLastCalledWith({ type: 'error', message: 'Copy failed.' })
  expect(renamed.getByRole('button', { name: path + ' diff' })).toHaveAttribute('aria-expanded', 'false')
  expect(urls()).toEqual(requests)
  expect(messages).toEqual([])
})

it('scopes paired viewed marks to the visible revision and preserves them on a failed probe', async () => {
  const { enter, request, fixture, urls } = await pairedReview('remote')
  const tabBefore = useWorkspaceStore.getState().getActiveTab(sessionId, 'side')
  fireEvent.click(enter)
  const section = within(await screen.findByTestId('workspace-review-section-' + path))
  const mark = section.getByRole('button', { name: 'Mark as viewed' })
  expect(mark).toHaveClass('h-11', 'w-11')
  const before = urls()
  fireEvent.click(mark)
  expect(section.getByRole('button', { name: 'Viewed' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'Mark as viewed' })).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(mark)
  expect(mark).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(mark)
  expect(urls()).toEqual(before)
  fireEvent.click(section.getByRole('button', { name: path + ' diff' }))
  expect(await section.findByRole('grid')).toHaveTextContent('unstaged one')
  request.mockRejectedValueOnce(new Error('offline'))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(section.getByRole('grid')).toHaveTextContent('unstaged one')
  expect(mark).toHaveAttribute('aria-pressed', 'true')
  await act(async () => { fireEvent.click(screen.getByTestId('workspace-review-refresh')) })
  expect(mark).toHaveAttribute('aria-pressed', 'true')
  fixture.revision = 'two'
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(section.getByRole('grid')).toHaveTextContent('unstaged two')
  expect(section.getByRole('button', { name: 'Mark as viewed' })).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(mark)
  fireEvent.click(screen.getByTestId('workspace-review-source'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Staged' }))
  await screen.findByRole('button', { name: path + ' diff' })
  expect(screen.queryByRole('button', { name: 'Viewed' })).toBeNull()
  expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toBe(tabBefore)
  expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true)
})

it.each([403, 204])('retains the last paired patch and viewed mark offline but clears both on an unusable response (%i)', async status => {
  const { enter, request } = await pairedReview('lan')
  fireEvent.click(enter)
  fireEvent.click(await screen.findByRole('button', { name: path + ' diff' }))
  await screen.findByRole('grid')
  const section = within(screen.getByTestId('workspace-review-section-' + path))
  fireEvent.click(section.getByRole('button', { name: 'Mark as viewed' }))
  const refresh = screen.getByTestId('workspace-review-refresh')
  request.mockRejectedValueOnce(new Error('Host unavailable'))
  await act(async () => { fireEvent.click(refresh) })
  expect(screen.getByRole('grid')).toHaveTextContent('unstaged one')
  expect(screen.getByRole('alert')).toHaveTextContent('Showing the last loaded version')
  expect(screen.getByRole('button', { name: 'Viewed' })).toBeDisabled()
  expect(section.getByRole('button', { name: 'Copy path' })).toBeDisabled()
  await act(async () => { fireEvent.click(refresh) })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'Viewed' })).toBeEnabled()
  request.mockResolvedValueOnce(new Response(null, { status }))
  await act(async () => { fireEvent.click(refresh) })
  expect(screen.queryByRole('grid')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Viewed' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to load this comparison.')
})

it('keeps the open paired branch patch when comparing the same ref fails offline', async () => {
  const { enter, request } = await pairedReview('remote')
  fireEvent.click(enter)
  await screen.findByRole('button', { name: path + ' diff' })
  const editBranch = () => {
    fireEvent.click(screen.getByTestId('workspace-review-source'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Compare branch…' }))
    return screen.getByRole('textbox', { name: 'Branch reference' })
  }
  fireEvent.change(editBranch(), { target: { value: 'origin/main' } })
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
  await screen.findByText('Branch: origin/main')
  fireEvent.click(screen.getByRole('button', { name: path + ' diff' }))
  expect(await screen.findByRole('grid')).toHaveTextContent('branch one')
  const field = editBranch()
  request.mockRejectedValueOnce(new Error('Host unavailable'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Compare' })) })
  expect(field).toBeVisible()
  expect(screen.getByRole('grid')).toHaveTextContent('branch one')
})

it('rejects paired review actions after a host, session or snapshot change', async () => {
  const { enter, phone, fixture } = await pairedReview('lan')
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  fireEvent.click(enter)
  const section = within(await screen.findByTestId('workspace-review-section-' + path))
  const mark = section.getByRole('button', { name: 'Mark as viewed' })
  const button = section.getByRole('button', { name: 'Copy path' })
  const tap = () => {
    fireEvent.click(mark)
    fireEvent.click(button)
    expect(mark).toHaveAttribute('aria-pressed', 'false')
    expect(copy).not.toHaveBeenCalled()
  }
  useTabStore.setState({ activeTabId: otherSession })
  tap()
  useTabStore.setState({ activeTabId: sessionId })
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  tap()
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  phone.connected = false
  tap()
  phone.connected = true
  fixture.diff = { viewRevision: 'newer-content' }
  fireEvent.click(section.getByRole('button', { name: path + ' diff' }))
  await screen.findByTestId('workspace-review-stale')
  tap()
})

it('switches paired Git sources, keeps the sheet on menu dismissal and opens current content in the original session', async () => {
  const { enter, request, urls } = await pairedReview('remote')
  fireEvent.click(enter)
  await screen.findByRole('button', { name: path + ' diff' })
  const picker = screen.getByTestId('workspace-review-source')
  expect(picker).toHaveClass('min-h-11')
  fireEvent.click(picker)
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Review workspace')
  for (const [label, source] of [['Staged', 'staged'], ['All uncommitted', 'uncommitted']] as const) {
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('menuitem', { name: label }))
    const toggle = await screen.findByRole('button', { name: path + ' diff' })
    expect(screen.queryByRole('grid')).toBeNull()
    fireEvent.click(toggle)
    expect(await screen.findByRole('grid')).toHaveTextContent(source + ' one')
    expect(screen.queryByRole('button', { name: /^(?:Unstage|Stage|Discard|Comment on) / })).toBeNull()
    expect(urls().slice(-1)).toEqual([reviewUrl + '/diff?' + new URLSearchParams({ source, path, oldPath })])
  }
  for (const [label, name, key, ref, source] of [
    ['Compare branch…', 'Branch reference', 'baseRef', 'origin/任务', 'branch'],
    ['View commit…', 'Commit reference', 'commit', '153ca83', 'commit'],
  ] as const) {
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('menuitem', { name: label }))
    const field = screen.getByRole('textbox', { name })
    expect(field).toHaveClass('h-11')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    if (source === 'commit') {
      const count = urls().length
      fireEvent.change(field, { target: { value: 'HEAD~1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
      expect(screen.getByRole('alert')).toBeVisible()
      expect(urls()).toHaveLength(count)
    }
    fireEvent.change(field, { target: { value: ref } })
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
    await screen.findByText(source === 'commit' ? 'Commit 153ca83' : 'Branch: origin/任务')
    expect(screen.getByText('Base: bbbbbbbbbb')).toBeVisible()
    expect(urls()).toContain(reviewUrl + '?' + new URLSearchParams({ source, [key]: ref }))
    fireEvent.click(screen.getByRole('button', { name: path + ' diff' }))
    expect(await screen.findByRole('grid')).toHaveTextContent(source + ' one')
    expect(urls().slice(-1)).toEqual([reviewUrl + '/diff?' + new URLSearchParams({ source, [key]: ref, path, oldPath })])
  }
  const count = urls().length
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(urls()).toHaveLength(count)
  fireEvent.click(screen.getByRole('button', { name: 'Open current content of ' + path }))
  expect(await screen.findByText('working copy')).toBeVisible()
  expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toMatchObject({ kind: 'file', path })
  expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  expect(request.mock.calls.some(([, url]) => url.startsWith(root + 'diff') || url.includes('turn-checkpoints'))).toBe(false)
})

it('withholds the paired Git entry on the local phone and ignores late taps from another host or session', async () => {
  const local = await setup('local', {}, {})
  await screen.findByText('No files')
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Import' })).toBeVisible()
  local.view.unmount()
  const { enter, phone, urls } = await pairedReview('lan')
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(null)
  fireEvent.click(enter)
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(phone)
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(enter)
  expect(urls()).toEqual([])
})

it('keeps invalid Git paths and mismatched patches out of the paired review and retries through refresh', async () => {
  const { enter, fixture, urls } = await pairedReview('lan')
  fixture.files = [reviewFile, { ...reviewFile, path: '../outside' }, { ...reviewFile, path: 'unsafe', oldPath: '/other' }]
  fixture.diff = { path: 'wrong.txt', diff: '@@ -0,0 +1 @@\n+other file' }
  fireEvent.click(enter)
  const toggle = await screen.findByRole('button', { name: path + ' diff' })
  expect(screen.getByRole('alert')).toHaveTextContent('outside the workspace')
  expect(screen.queryByText(/unsafe|outside\//)).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Copy path' })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: 'Mark as viewed' })).toHaveLength(1)
  fireEvent.click(toggle)
  await screen.findByText('Unable to load this comparison.')
  expect(screen.queryByRole('grid')).toBeNull()
  fixture.diff = {}
  const refresh = screen.getByRole('button', { name: 'Refresh' })
  expect(refresh).toHaveClass('h-11', 'w-11')
  fireEvent.click(refresh)
  expect(await screen.findByRole('grid')).toHaveTextContent('unstaged one')
  expect(urls().filter(url => url.includes('/diff'))).toHaveLength(2)
})

it.each([403, 404])('keeps paired files reachable on Git refusal (%i) with no fallback request', async code => {
  const { request, enter, urls } = await pairedReview('remote')
  request.mockResolvedValueOnce(Response.json({ error: 'internal server detail' }, { status: code }))
  fireEvent.click(enter)
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load this comparison.')
  expect(screen.queryByText(/internal server detail/)).toBeNull()
  expect(urls()).toEqual([reviewUrl + '?source=unstaged'])
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByRole('button', { name: 'Changed files' })).toBeVisible()
})

it('requires fresh paired Git status when reopening from changed files and preserves the return view', async () => {
  const { request, enter, urls } = await pairedReview('remote')
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  await screen.findByRole('button', { name: 'File tree' })
  fireEvent.click(enter)
  fireEvent.click(await screen.findByRole('button', { name: path + ' diff' }))
  await screen.findByRole('grid')
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  await screen.findByRole('button', { name: 'File tree' })
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })) })
  expect(urls().slice(-1)).toEqual([reviewUrl + '?source=unstaged'])
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to load this comparison.')
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByRole('button', { name: 'File tree' })).toBeVisible()
})

it('clears the paired Git patch after revision access is denied and only resumes after manual refresh', async () => {
  const { request, enter, urls, fixture } = await pairedReview('lan')
  fireEvent.click(enter)
  fireEvent.click(await screen.findByRole('button', { name: path + ' diff' }))
  await screen.findByRole('grid')
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(urls().slice(-1)).toEqual([reviewUrl + '/revision?source=unstaged'])
  expect(screen.queryByRole('grid')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to load this comparison.')
  const count = urls().length
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(urls()).toHaveLength(count)
  fixture.diff = { truncated: true, partial: true, bytes: 4096, diff: undefined }
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText(/File is too large to show a diff/)).toBeVisible()
  expect(screen.queryByRole('grid')).toBeNull()
})

it('distinguishes an unavailable paired Git repository from a clean comparison', async () => {
  const { request, enter, urls } = await pairedReview('lan')
  request.mockResolvedValueOnce(Response.json({ state: 'not_git_repo', error: 'private path' }))
  fireEvent.click(enter)
  expect(await screen.findByText('This folder is not a Git repository.')).toBeVisible()
  expect(screen.queryByText(/No changes in this comparison|private path/)).toBeNull()
  expect(urls()).toEqual([reviewUrl + '?source=unstaged'])
})

it('handles empty and binary paired Git patches on demand and keeps only the selected file open', async () => {
  const { enter, fixture, urls } = await pairedReview('remote')
  fixture.diff = { diff: '' }
  fireEvent.click(enter)
  const first = await screen.findByRole('button', { name: path + ' diff' })
  const filter = screen.getByRole('searchbox', { name: 'Filter files…' })
  expect(filter).toHaveClass('h-11')
  fireEvent.click(first)
  expect(await screen.findByText('No changes in this comparison')).toBeVisible()
  expect(screen.getByText(oldPath + ' → ' + path)).toBeVisible()
  fixture.diff = { binary: true, diff: undefined }
  fireEvent.click(screen.getByRole('button', { name: 'deleted.ts diff' }))
  expect(await screen.findByText('Binary file')).toBeVisible()
  expect(first).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('grid')).toBeNull()
  fireEvent.change(filter, { target: { value: 'deleted' } })
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  expect(urls().filter(url => url.includes('/diff'))).toHaveLength(2)
})

it('cancels the paired status read when leaving review before it resolves', async () => {
  const { request, enter, urls } = await pairedReview('lan')
  request.mockImplementationOnce((_method, _url, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  }))
  fireEvent.click(enter)
  const signal = request.mock.lastCall![2]
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Back' })) })
  expect(signal.aborted).toBe(true)
  expect(urls()).toEqual([reviewUrl + '?source=unstaged'])
  expect(screen.getByRole('searchbox')).toBeVisible()
})

it.each([204, 401, 403, 404, 413])('keeps native files and the tree reachable on a paired status failure (%i)', async code => {
  const { request, messages, subscribe } = await setup('remote', {}, {})
  await screen.findByText('No files')
  request.mockResolvedValueOnce(new Response(null, { status: code }))
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  expect(screen.queryByText('No current workspace changes were found.')).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status'])
  fireEvent.click(screen.getByRole('button', { name: 'All files' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  expect(await screen.findByRole('searchbox')).toBeVisible()
  expect(subscribe).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps a paired plain folder distinct from an incomplete status and a missing diff endpoint', async () => {
  const { request, messages } = await setup('lan', {}, {})
  await screen.findByText('No files')
  request.mockResolvedValueOnce(Response.json({ state: 'not_git_repo', changedFiles: [] }))
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByText('This folder is not a Git repository.')).toBeVisible()
  const refresh = screen.getByRole('button', { name: 'Refresh workspace' })
  request.mockResolvedValueOnce(Response.json({ state: 'ok', workDir: 'D:/project' }))
  fireEvent.click(refresh)
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  fireEvent.click(refresh)
  const compare = await screen.findByRole('button', { name: path + ' diff' })
  request.mockResolvedValueOnce(Response.json({ error: 'Unsupported' }, { status: 404 }))
  fireEvent.click(compare)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the change.')
  expect(screen.queryByRole('grid')).toBeNull()
  useTabStore.setState({ activeTabId: otherSession })
  fireEvent.click(screen.getByRole('button', { name: 'Open current content of ' + path }))
  expect(messages).toEqual([{ type: 'file', sessionId, path }])
  expect(useTabStore.getState().activeTabId).toBe(otherSession)
  useTabStore.setState({ activeTabId: sessionId })
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('grid')).toHaveTextContent('new line')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([
    root + 'tree', root + 'status', root + 'status', root + 'status',
    root + 'diff?' + new URLSearchParams({ path }), root + 'diff?' + new URLSearchParams({ path }),
  ])
})
