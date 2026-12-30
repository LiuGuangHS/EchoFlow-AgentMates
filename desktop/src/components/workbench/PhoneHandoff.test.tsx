import '@testing-library/jest-dom/vitest'
import { createHash, webcrypto } from 'node:crypto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TabBar } from '@/components/layout/TabBar'
import { WorkspaceHeaderProvider } from '@/components/layout/WorkspaceHeaderContext'
import * as workspace from '@/lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../../src/shared/phoneWorkspace'
import { handoffRoute } from '../../../../src/shared/workspaceHandoff'
import { PhoneWorkspaceFiles } from './PhoneWorkspaceFiles'

const sessionId = crypto.randomUUID()
const messageId = crypto.randomUUID()
const hostId = crypto.randomUUID()
const id = crypto.randomUUID()
const snapshot = 'a'.repeat(32) + ':' + 'b'.repeat(64)
const opener = { name: 'Send to desktop' }
const scrollIntoView = HTMLElement.prototype.scrollIntoView

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubEnv('MODE', 'phone-workspace')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected fetch')))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  useSettingsStore.setState({ locale: 'en' })
  useTabStore.setState({ activeTabId: sessionId, tabs: [{ type: 'session', status: 'idle', title: 'Main', sessionId }] })
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...createDefaultSessionState(),
      messages: [{ id: 'ui', type: 'user_text', transcriptMessageId: messageId, content: 'Private message', timestamp: 0 }],
    },
  } })
})

afterEach(() => {
  cleanup()
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  window.dispatchEvent(new Event('pagehide'))
  useWorkspaceContentStore.getState().clearSession(sessionId)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function start(options: { local?: boolean; old?: boolean; text?: string; tail?: string } = {}) {
  const requests: Extract<WorkspaceRequest, { type: 'request' }>[] = []
  const reply = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  const phone = new workspace.PhoneWorkspace({ postMessage(raw) {
    const message = JSON.parse(raw) as WorkspaceRequest
    if (message.type !== 'request') return
    const { path, id: requestId } = message
    const respond = (body: unknown, status = 200) => queueMicrotask(() => reply({ type: 'response', id: requestId, status, body }))
    if (path.includes('/workspace/tree')) return respond({ state: 'ok', path: '', entries: [] })
    if (path.includes('/workspace/status')) return respond({ state: 'ok', workDir: '/repo', isGitRepo: true, changedFiles: [] })
    if (path.includes('/workspace/file')) {
      if (options.text) return respond({
        state: 'ok', path: 'a.ts', previewType: 'text', content: options.text, language: 'typescript',
        size: new TextEncoder().encode(options.text + (options.tail ?? '')).length, truncated: !!options.tail,
        ...(options.tail && { version: createHash('sha256').update(options.text + options.tail).digest('hex') }),
      })
      return respond({ state: 'ok', path: 'a.ts', previewType: 'text', content: 'private code\nnew\n', language: 'typescript' })
    }
    requests.push(message)
    if (options.old) return respond(undefined, 404)
    if (path === handoffRoute + '/prepare') {
      const { review } = message.body as { review: boolean }
      return respond({ hostId, id, sessionId, expiresAt: Date.now() + 60_000, ...(review && { snapshot }) })
    }
    return respond({ sent: true })
  } })
  const ready = phone.start()
  reply({ type: 'welcome', name: 'Desk', handoff: true, ...(options.local && { projectRoot: '/phone' }) })
  await ready
  vi.spyOn(workspace, 'getPhoneWorkspace').mockReturnValue(phone)
  vi.spyOn(workspace, 'getPhoneTransport').mockReturnValue(phone)
  return { phone, requests }
}

async function send() {
  const button = screen.getByRole('button', { name: 'Send' })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await screen.findByText('Sent. Open it on your desktop.')
  expect(fetch).not.toHaveBeenCalled()
}

it.each(['session', 'message'])('the active tab sends only the selected %s identity through the native port', async kind => {
  const { requests } = await start()
  render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
  expect(requests).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', opener))
  expect(screen.getByRole('dialog', { name: 'Send to Desk' })).toBeVisible()
  if (kind === 'message') {
    fireEvent.change(screen.getByRole('combobox', { name: 'Recent messages' }), { target: { value: messageId } })
  }
  await send()
  expect(requests.map(request => request.body)).toEqual([
    { sessionId, review: false },
    { hostId, id, sessionId, target: kind === 'session' ? { kind } : { kind, messageId } },
  ])
})

it('distinguishes identical previews even for the same speaker and time, sending only the selected UUID', async () => {
  const { requests } = await start()
  const preview = 'Same text '.repeat(10)
  const timestamp = new Date(2026, 11, 30, 14, 7).getTime()
  const repeated = { type: 'user_text' as const, content: preview, timestamp }
  useChatStore.setState({ sessions: {
    [sessionId]: {
      ...createDefaultSessionState(),
      messages: [
        { ...repeated, id: 'first', transcriptMessageId: crypto.randomUUID() },
        { ...repeated, id: 'second', transcriptMessageId: messageId },
        { ...repeated, id: 'third', type: 'assistant_text', transcriptMessageId: crypto.randomUUID(), content: preview + 'more' },
      ],
    },
  } })
  render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
  fireEvent.click(screen.getByRole('button', opener))
  const options = screen.getAllByRole('option')
  expect(options).toHaveLength(4)
  expect(options[1]).toHaveTextContent(/^3\. Assistant · 14:07 · Same text/)
  expect(options[2]).toHaveTextContent(/^2\. User · 14:07 · Same text/)
  expect(options[3]).toHaveTextContent(/^1\. User · 14:07 · Same text/)
  expect(options[2]).toHaveAttribute('value', messageId)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: messageId } })
  await send()
  expect(requests[1]?.body).toEqual({ hostId, id, sessionId, target: { kind: 'message', messageId } })
})

it.each(['file', 'review'])('the actual phone files sheet sends the current %s target', async kind => {
  const { phone, requests } = await start()
  const path = kind === 'file' ? 'a.ts' : ''
  render(<PhoneWorkspaceFiles sessionId={sessionId} sessionRoot="/repo" phone={phone} tab={{
    id: 'tab', kind: 'file', dock: 'side', preview: true, createdAt: 0, path,
  }} />)
  if (!path) fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  fireEvent.click(await screen.findByRole('button', opener))
  if (path) {
    const line = screen.getByRole('spinbutton', { name: 'Line number' })
    fireEvent.change(line, { target: { value: '0' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.change(line, { target: { value: '2' } })
  } else expect(screen.getByText('Review of uncommitted changes')).toBeVisible()
  await send()
  expect(requests.map(request => request.body)).toEqual([
    { sessionId, review: !path },
    { hostId, id, sessionId, target: path ? { kind, path, line: 2 } : { kind, snapshot } },
  ])
})

it.each(['send', 'refresh', 'truncated preview'])('binds the actual phone preview bytes and limits the line on %s', async outcome => {
  vi.stubGlobal('crypto', webcrypto)
  const text = '标题\r\nsecond'
  const tail = outcome === 'truncated preview' ? '\nhidden line' : ''
  const options = { text, tail }
  const { phone, requests } = await start(options)
  render(<PhoneWorkspaceFiles sessionId={sessionId} sessionRoot="/repo" phone={phone} tab={{
    id: 'tab', kind: 'file', dock: 'side', preview: true, createdAt: 0, path: 'a.ts',
  }} />)
  fireEvent.click(await screen.findByRole('button', opener))
  const line = screen.getByRole('spinbutton', { name: 'Line number' })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
  if (outcome === 'refresh') {
    options.text = '改写\r\nsecond'
    await act(() => useWorkspaceContentStore.getState().loadFile(sessionId, 'a.ts', { force: true }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This location expired or changed')
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
    expect(requests.map(request => request.path)).toEqual([handoffRoute + '/prepare'])
    return
  }
  fireEvent.change(line, { target: { value: '3' } })
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  fireEvent.change(line, { target: { value: '2' } })
  await send()
  expect(requests[1]?.body).toEqual({
    hostId, id, sessionId, target: { kind: 'file', path: 'a.ts', line: 2, version: createHash('sha256').update(text + tail).digest('hex') },
  })
})

it('keeps the local phone out and ends an unsupported request at the handshake', async () => {
  await start({ local: true })
  const view = render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
  expect(screen.queryByRole('button', opener)).toBeNull()
  view.unmount()
  window.dispatchEvent(new Event('pagehide'))
  const { requests } = await start({ old: true })
  render(<WorkspaceHeaderProvider><TabBar /></WorkspaceHeaderProvider>)
  fireEvent.click(screen.getByRole('button', opener))
  expect(await screen.findByRole('alert')).toHaveTextContent('Handoff is unavailable')
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  expect(requests).toHaveLength(1)
})
