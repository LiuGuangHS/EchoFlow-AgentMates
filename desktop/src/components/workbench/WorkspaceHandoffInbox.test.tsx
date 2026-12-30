import '@testing-library/jest-dom/vitest'
import { createHash, webcrypto } from 'node:crypto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDefaultBaseUrl, setApiConnection } from '@/api/client'
import { MessageList } from '@/components/chat/MessageList'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useTrajectoryViewStore } from '@/stores/trajectoryViewStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { handoffRoute } from '../../../../src/shared/workspaceHandoff'
import { WorkspaceFileTab } from './WorkspaceFileTab'
import { WorkspaceHandoffInbox } from './WorkspaceHandoffInbox'

const sessionId = crypto.randomUUID()
const key = { id: crypto.randomUUID(), hostId: crypto.randomUUID() }
const address = 'http://127.0.0.1:4567'
const target = { kind: 'file', path: 'src/main.ts', line: 24 }
const item = { ...key, sessionId, expiresAt: Date.now() + 300_000, target }
const summary = {
  id: sessionId, title: 'Project', modifiedAt: '2026-12-30', createdAt: '2026-12-29',
  workDir: '/repo', workDirExists: true, projectPath: '/repo', messageCount: 2,
}

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  setApiConnection(address, 'fixture-desktop')
  useTabStore.setState({ activeTabId: 'other', tabs: [] })
})

afterEach(() => {
  cleanup()
  setApiConnection(getDefaultBaseUrl(), null)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useTrajectoryViewStore.setState(useTrajectoryViewStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useWorkspaceContentStore.getState().clearSession(sessionId)
  useWorkspaceStore.setState({ bySession: {} })
  vi.restoreAllMocks()
  useUIStore.setState(useUIStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

function fixture(response: () => Response | Promise<Response>, pending: unknown = item, preview: {
  content?: string; size?: number; truncated?: boolean; version?: string
} = {}) {
  const calls: { method: string | undefined; path: string; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname
    calls.push({ method: init.method, path, body: init.body && JSON.parse(String(init.body)) })
    if (path === handoffRoute + '/inbox') return Response.json({ pending })
    if (path === '/api/sessions/' + sessionId + '/summary') return Response.json(summary)
    if (path.endsWith('/workspace/file')) return Response.json({
      state: 'ok', previewType: 'text', path: new URL(input).searchParams.get('path'),
      content: '# Header\n' + 'Current\n'.repeat(24), language: 'text',
      ...preview,
    })
    if (path === handoffRoute + '/open' || path === handoffRoute + '/dismiss') return response()
    throw new Error('Unexpected request')
  }))
  render(<WorkspaceHandoffInbox />)
  return calls
}

it('displays a passive location and opens the exact workspace file and line only on a desktop click', async () => {
  const send = vi.spyOn(useChatStore.getState(), 'sendMessage')
  const calls = fixture(() => Response.json(item))
  const open = await screen.findByRole('button', { name: 'Open' })
  expect(screen.getByRole('status')).toHaveTextContent('src/main.ts')
  expect(calls.map(call => call.path)).toEqual([handoffRoute + '/inbox'])
  expect(useTabStore.getState().activeTabId).toBe('other')
  fireEvent.click(open)
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(calls.filter(call => call.method === 'POST')).toEqual([{ method: 'POST', path: handoffRoute + '/open', body: key }])
  expect(useTabStore.getState().activeTabId).toBe(sessionId)
  expect(useSessionStore.getState().sessions[0]?.title).toBe('Project')
  expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toMatchObject({
    kind: 'file', path: target.path, reveal: { line: target.line },
  })
  expect(send).not.toHaveBeenCalled()
})

it.each(['different bytes', 'line outside preview'])('keeps the original tab after /open when the file has %s', async reason => {
  vi.stubGlobal('crypto', webcrypto)
  const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  const version = createHash('sha256').update('# Header\n' + 'Earlier\n'.repeat(24)).digest('hex')
  const stale = { ...item, target: reason === 'different bytes' ? { ...target, version } : { ...target, line: 27 } }
  const calls = fixture(() => Response.json(stale), stale)
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(calls.filter(call => call.path.endsWith('/workspace/file'))).toHaveLength(1)
  expect(useTabStore.getState().activeTabId).toBe('other')
  expect(useWorkspaceStore.getState().getActiveTab(sessionId, 'side')).toBeNull()
  expect(toast).toHaveBeenCalledOnce()
})

it.each([true, false])('checks the complete file digest on a truncated desktop preview (same tail %s)', async same => {
  vi.stubGlobal('crypto', webcrypto)
  const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  const content = '# Header\n' + 'Current\n'.repeat(24)
  const digest = (tail: string) => createHash('sha256').update(content + tail).digest('hex')
  const pending = { ...item, target: { ...target, version: digest('tail') } }
  fixture(() => Response.json(pending), pending, {
    content, truncated: true, size: content.length + 4, version: digest(same ? 'tail' : 'edit'),
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(useTabStore.getState().activeTabId).toBe(same ? sessionId : 'other')
  expect(toast).toHaveBeenCalledTimes(same ? 0 : 1)
})

it('keeps the session, path and line independently readable for a long file target', async () => {
  const title = 'December review — client actions and current workspace'
  const path = 'projects/' + 'a-long-directory/'.repeat(25) + 'december-review.md'
  useSessionStore.setState({ sessions: [{ ...summary, title }] })
  fixture(() => Response.json({}), { ...item, target: { ...target, path, line: 1_000_000 } })
  const status = await screen.findByRole('status')
  expect(screen.getByText('From phone · ' + title)).toBeVisible()
  expect(screen.getByText(path)).toHaveAttribute('dir', 'ltr')
  expect(screen.getByText('Line 1000000')).toBeVisible()
  expect(status).toHaveAttribute('title', expect.stringContaining(path))
  expect(status).toHaveAttribute('title', expect.stringContaining(title))
  expect(status).toHaveAttribute('title', expect.stringContaining('Line 1000000'))
})

it('dismisses without reading session metadata or navigating', async () => {
  const calls = fixture(() => Response.json({ dismissed: true }))
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss notification' }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(calls.map(call => call.path)).toEqual([handoffRoute + '/inbox', handoffRoute + '/dismiss'])
  expect(useTabStore.getState().activeTabId).toBe('other')
})

it.each([false, true])('refreshes a cached Markdown file and marks the requested source line (versioned %s)', async versioned => {
  vi.stubGlobal('crypto', webcrypto)
  const path = 'notes.md'
  const version = createHash('sha256').update('# Header\n' + 'Current\n'.repeat(24)).digest('hex')
  const markdown = { ...item, target: { ...target, path, line: 2, ...(versioned && { version }) } }
  useWorkspaceContentStore.setState({
    filesByKey: { [sessionId + '::' + path]: { state: 'ok', content: 'Previous', path } },
    treeByKey: { [sessionId + '::']: { state: 'ok', path: '', entries: [] } },
    statusBySession: { [sessionId]: {
      state: 'ok', workDir: '/repo', isGitRepo: true, changedFiles: [], repoName: 'Repo', branch: null,
    } },
  })
  fixture(() => Response.json(markdown), markdown)
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  const tab = useWorkspaceStore.getState().getActiveTab(sessionId, 'side')
  if (tab?.kind !== 'file') throw new Error('Expected a file tab')
  expect(useWorkspaceContentStore.getState().getFile(sessionId, path)?.content).toContain('Current')
  await act(async () => { render(<WorkspaceFileTab sessionId={sessionId} tab={tab} />) })
  const line = document.querySelector('[data-workspace-line-number="2"]')
  expect(line).toHaveTextContent('Current')
  expect(line?.className).toContain('bg-[var(--color-brand-soft)]')
})

it('locates the transcript UUID in the rendered chat only after opening a message', async () => {
  const messageId = crypto.randomUUID()
  const message = { ...item, target: { kind: 'message', messageId } }
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...createDefaultSessionState(), connectionState: 'connected', historyHydrated: true, historyStatus: 'ready',
      messages: [
        { id: 'first', type: 'user_text', content: 'Text', timestamp: 1 },
        { id: 'second', type: 'user_text', transcriptMessageId: messageId, content: 'Text', timestamp: 2 },
      ],
    },
  } })
  fixture(() => Response.json(message), message)
  const { container } = render(<MessageList />)
  const open = await screen.findByRole('button', { name: 'Open' })
  expect(container.querySelector('.chat-render-item--navigation-target')).toBeNull()
  fireEvent.click(open)
  await waitFor(() => expect(container.querySelector('.chat-render-item--navigation-target'))
    .toHaveAttribute('data-chat-render-item-key', 'second'))
  expect(useTrajectoryViewStore.getState().nav).toBeNull()
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
})

it('disables repeated clicks and ignores a late open after changing the connection twice', async () => {
  let finish!: (value: Response) => void
  const late = new Promise<Response>(resolve => { finish = resolve })
  const calls = fixture(() => late)
  const open = await screen.findByRole('button', { name: 'Open' })
  fireEvent.click(open)
  await waitFor(() => expect(calls.some(call => call.path.endsWith('/open'))).toBe(true))
  expect(open).toBeDisabled()
  await act(async () => {
    setApiConnection('http://127.0.0.1:4568', 'other')
    setApiConnection(address, 'fixture-desktop')
    finish(Response.json(item))
  })
  expect(useTabStore.getState().activeTabId).toBe('other')
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
})

it('shows a failure and leaves navigation alone if the host rejects the pending target', async () => {
  const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  fixture(() => Response.json({ error: 'HANDOFF_STALE' }, { status: 409 }))
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }))
  await waitFor(() => expect(toast).toHaveBeenCalledOnce())
  expect(useTabStore.getState().activeTabId).toBe('other')
})

it.each([{ ...item, expiresAt: 1 }, { ...item, target: { kind: 'terminal' } }])('filters unavailable targets', async invalid => {
  await act(async () => { fixture(() => Response.json({}), invalid) })
  expect(screen.queryByRole('button')).toBeNull()
})
