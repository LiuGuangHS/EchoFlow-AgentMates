import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePreviewSelectionStore } from '@/stores/previewSelectionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { WorkspaceBrowserSelectionBar } from './WorkspaceBrowserSelectionBar'
import { handleBrowserSelectionEvent } from '@/lib/workspace/browserSelections'

const { sendMessage, message } = vi.hoisted(() => ({ sendMessage: vi.fn(), message: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/stores/chatStore', () => ({ useChatStore: { getState: () => ({ sendMessage }) } }))
vi.mock('@/lib/workspace/browserHost', () => ({ workspaceBrowserHost: { message } }))

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  usePreviewSelectionStore.setState({ bySession: {} })
  sendMessage.mockReset()
  message.mockReset()
})
afterEach(cleanup)

it('shows one pending action and keeps a refused batch available for explicit retry', async () => {
  handleBrowserSelectionEvent('session', 'a', { type: 'selection', persistent: true, payload: {
    pageUrl: 'https://same.test/', delivery: 'queue', draftItemId: 'title',
    element: { selector: '#title', tag: 'p', classes: [] },
  } })
  let finish!: (result: { ok: boolean }) => void
  message.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  sendMessage.mockReturnValueOnce(false)
  render(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="a" />)
  const send = screen.getByRole('button', { name: 'Send 1' })
  fireEvent.click(send)
  try {
    expect(send).toHaveAttribute('aria-busy', 'true')
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
    fireEvent.click(send)
    fireEvent.click(screen.getByRole('button', { name: /Undo/ }))
    expect(message).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => finish({ ok: true }))
  }
  expect(send).toBeEnabled()
  expect(screen.getByRole('alert')).toHaveTextContent('kept on this page')
  expect(send).toHaveAccessibleDescription(screen.getByRole('alert').textContent!)
  expect(sendMessage).toHaveBeenCalledTimes(1)
  await act(async () => { fireEvent.click(send) })
  expect(sendMessage).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
})

it('keeps uncertain delivery attached to its page when remounted and clears it on undo', async () => {
  sendMessage.mockImplementationOnce(() => { throw new Error('after write') })
  handleBrowserSelectionEvent('session', 'a', { type: 'selection', payload: {
    delivery: 'send', pageUrl: 'https://same.test/', element: { selector: '#title', tag: 'p', classes: [] },
  } })
  const view = render(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="a" />)
  expect(screen.getByRole('alert')).toHaveTextContent('Check the conversation before sending again')
  view.rerender(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="b" />)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  view.rerender(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="a" />)
  expect(screen.getByRole('alert')).toHaveTextContent('Check the conversation before sending again')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Undo/ })) })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(sendMessage).toHaveBeenCalledTimes(1)
})

it('keeps queued picks out of chat until Send, with page-specific undo and clear', async () => {
  for (const page of ['a', 'b']) handleBrowserSelectionEvent('session', page, {
    type: 'selection', payload: { pageUrl: 'https://same.test/', delivery: 'queue', draftItemId: `${page}-1`, element: { selector: '#title', tag: 'h1', classes: [] }, screenshot: { dataUrl: 'data:image/png;base64,AAAA' } },
  })
  expect(sendMessage).not.toHaveBeenCalled()
  expect(message).toHaveBeenCalledWith('a', expect.objectContaining({ type: 'enter-picker', mode: 'batch', label: 2 }))
  const view = render(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="a" />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/ })) })
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledWith('session', expect.any(String), [expect.objectContaining({ selectionNumber: 1 })], expect.any(Object))
  expect(usePreviewSelectionStore.getState().bySession.a).toBeUndefined()
  expect(usePreviewSelectionStore.getState().bySession.b?.items).toHaveLength(1)
  view.rerender(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="b" />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Undo/ })) })
  expect(message).toHaveBeenCalledWith('b', { v: 1, type: 'undo-selection', itemId: 'b-1' })
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
})

it('clears a draft only on the addressed page', async () => {
  handleBrowserSelectionEvent('session', 'a', { type: 'selection', payload: { pageUrl: '', delivery: 'queue', element: { selector: '#a', tag: 'p', classes: [] } } })
  render(<WorkspaceBrowserSelectionBar sessionId="session" browserTabId="a" />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Clear/ })) })
  expect(message).toHaveBeenCalledWith('a', { v: 1, type: 'clear-selection-draft' })
  expect(usePreviewSelectionStore.getState().bySession.a).toBeUndefined()
})
