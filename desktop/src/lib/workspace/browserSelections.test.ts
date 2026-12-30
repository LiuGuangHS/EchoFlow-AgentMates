import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePreviewSelectionStore, MAX_PREVIEW_SELECTIONS } from '../../stores/previewSelectionStore'
import { endConnection } from '../../api/connectionLifetime'
import {
  discardBrowserSelections, discardNavigatedBrowserSelections, handleBrowserSelectionEvent,
  sendBrowserSelections, undoBrowserSelection,
} from './browserSelections'

const { sendMessage, message, ui } = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  message: vi.fn(async () => ({ ok: true })),
  ui: { addToast: vi.fn() },
}))
const { addToast } = ui
vi.mock('../../stores/chatStore', () => ({ useChatStore: { getState: () => ({ sendMessage }) } }))
vi.mock('../../stores/uiStore', () => ({ useUIStore: { getState: () => ui } }))
vi.mock('./browserHost', () => ({ workspaceBrowserHost: { message } }))

beforeEach(() => {
  usePreviewSelectionStore.setState({ bySession: {}, pending: {} })
  sendMessage.mockReset()
  message.mockReset()
  addToast.mockClear()
})

describe('browser selection drafts', () => {
  function queue(id: string) {
    handleBrowserSelectionEvent('task', 'page', {
      type: 'selection', persistent: true, payload: {
        pageUrl: 'https://example.test/', delivery: 'queue', draftItemId: id,
        element: { selector: '#' + id, tag: 'p', classes: [] },
      },
    })
  }

  const draft = () => usePreviewSelectionStore.getState().bySession.page

  const direct = () => handleBrowserSelectionEvent('task', 'page', {
    type: 'selection', persistent: true, payload: {
      delivery: 'send', draftItemId: 'edit', pageUrl: 'https://example.test/',
      element: { selector: '#hero', tag: 'h1', classes: [] },
      change: { description: 'Shorter title' },
      screenshot: { dataUrl: 'data:image/png;base64,AAAA' },
    },
  })

  it('retains a refused direct edit, screenshot and exact prompt through manual retry', async () => {
    sendMessage.mockReturnValueOnce(false)
    direct()
    expect(draft()?.items.map(item => item.id)).toEqual(['edit'])
    expect(message).toHaveBeenCalledWith('page', { v: 1, type: 'exit-picker' })
    await sendBrowserSelections('task', 'page')
    expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0])
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(draft()).toBeUndefined()
  })

  it('acknowledges a successful direct edit without ending persistent annotation', () => {
    direct()
    expect(draft()).toBeUndefined()
    expect(message.mock.calls).toEqual([['page', { v: 1, type: 'commit-selection-draft', itemIds: ['edit'] }]])
  })

  it.each(['single', 'batch'])('preserves an uncertain %s without automatically sending again', async kind => {
    sendMessage.mockImplementationOnce(() => { throw new Error('socket closed after write') })
    if (kind === 'single') direct()
    else {
      queue('one')
      await sendBrowserSelections('task', 'page')
    }
    expect(draft()?.items).toHaveLength(1)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(draft()?.deliveryIssue).toBe('uncertain')
    expect(message.mock.calls).toEqual([['page', { v: 1, type: 'exit-picker' }]])
  })

  it('keeps the specific refusal already reported by chat', async () => {
    queue('one')
    sendMessage.mockImplementationOnce(() => {
      ui.addToast({ type: 'info', message: 'image unsupported' })
      return false
    })
    await sendBrowserSelections('task', 'page')
    expect(addToast).toHaveBeenCalledTimes(1)
    expect(draft()?.items).toHaveLength(1)
  })

  it('keeps a batch on a refused send and commits it once on explicit retry', async () => {
    queue('one')
    const first = draft()
    sendMessage.mockReturnValueOnce(false)
    await sendBrowserSelections('task', 'page')
    expect(draft()?.items).toBe(first?.items)
    expect(draft()?.deliveryIssue).toBe('refused')
    expect(message).toHaveBeenCalledTimes(1)
    expect(addToast).not.toHaveBeenCalled()
    await sendBrowserSelections('task', 'page')
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(message).toHaveBeenLastCalledWith('page', { v: 1, type: 'commit-selection-draft', itemIds: ['one'] })
    expect(draft()).toBeUndefined()
  })

  it.each(['append', 'replace', 'navigate', 'connection'] as const)('cancels a send when exit-picker outlives a draft (%s)', async change => {
    queue('one')
    const sent = sendBrowserSelections('task', 'page')
    if (change === 'replace') usePreviewSelectionStore.getState().clear('page')
    if (change === 'replace' || change === 'append') queue('one')
    if (change === 'navigate') discardNavigatedBrowserSelections('page')
    if (change === 'connection') endConnection()
    const updated = draft()
    await sent
    expect(sendMessage).not.toHaveBeenCalled()
    expect(message).toHaveBeenCalledTimes(1)
    expect(draft()).toBe(updated)
  })

  it.each(['new', 'one'])('retains a new selection %s while the accepted commit settles', async id => {
    queue('one')
    message.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(async () => {
      if (id === 'one') usePreviewSelectionStore.getState().clear('page')
      queue(id)
      throw new Error('page closed after submission')
    })
    await sendBrowserSelections('task', 'page')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(draft()?.items.map(item => item.id)).toEqual([id])
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('page closed') }))
  })

  it('shares a page lock between send, discard and undo until the decision is handed off', async () => {
    queue('one')
    queue('two')
    await Promise.all([
      sendBrowserSelections('task', 'page'),
      undoBrowserSelection('page'),
      discardBrowserSelections('page'),
      sendBrowserSelections('task', 'page'),
    ])
    expect(message.mock.calls).toEqual([
      ['page', { v: 1, type: 'exit-picker' }],
      ['page', { v: 1, type: 'commit-selection-draft', itemIds: ['one', 'two'] }],
    ])
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(draft()).toBeUndefined()
  })

  it.each(['send', 'undo'])('handles a host rejection without consuming the original %s', async operation => {
    queue('one')
    const original = draft()
    message.mockResolvedValueOnce({ ok: false })
    if (operation === 'send') await sendBrowserSelections('task', 'page')
    else await undoBrowserSelection('page')
    expect(draft()).toBe(original)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(message).toHaveBeenCalledTimes(1)
    expect(addToast).toHaveBeenCalledTimes(1)
  })

  it('does not undo the same id from a replacement document after exiting the picker', async () => {
    queue('one')
    const pending = undoBrowserSelection('page')
    usePreviewSelectionStore.getState().clear('page')
    queue('one')
    const replacement = draft()
    await pending
    expect(message).toHaveBeenCalledTimes(1)
    expect(draft()).toBe(replacement)
  })

  it('retires only the item actually undone when a later capture was added during undo', async () => {
    queue('one')
    queue('two')
    const pending = undoBrowserSelection('page')
    queue('three')
    await pending
    expect(message).toHaveBeenCalledWith('page', { v: 1, type: 'undo-selection', itemId: 'two' })
    expect(draft()?.items.map(item => [item.id, item.number])).toEqual([['one', 1], ['three', 3]])
  })

  it('preserves the original undo counter when undo fails or is repeated', async () => {
    queue('one')
    queue('two')
    message.mockRejectedValueOnce(new Error('host failed'))
    await undoBrowserSelection('page')
    expect(draft()?.items.map(item => item.id)).toEqual(['one', 'two'])
    await Promise.all([undoBrowserSelection('page'), undoBrowserSelection('page')])
    expect(message).toHaveBeenCalledTimes(2)
    queue('three')
    expect(draft()?.items.map(item => item.number)).toEqual([1, 3])
  })

  it.each(['exit-picker', 'clear-selection-draft'])('retains the batch and allows retry after a failed %s', async step => {
    queue('one')
    const draft = usePreviewSelectionStore.getState().bySession.page
    if (step === 'clear-selection-draft') message.mockResolvedValueOnce({ ok: true })
    message.mockRejectedValueOnce(new Error('host denied cleanup'))
    await discardBrowserSelections('page')
    expect(usePreviewSelectionStore.getState().bySession.page).toBe(draft)
    expect(message).toHaveBeenLastCalledWith('page', { v: 1, type: step })
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('host denied cleanup') }))
    await discardBrowserSelections('page')
    expect(usePreviewSelectionStore.getState().bySession.page).toBeUndefined()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('does not clear a replacement with the same item id while waiting for the host', async () => {
    queue('one')
    const original = usePreviewSelectionStore.getState().bySession.page
    const discard = discardBrowserSelections('page')
    usePreviewSelectionStore.getState().clear('page')
    queue('one')
    const replacement = usePreviewSelectionStore.getState().bySession.page
    expect(replacement).not.toBe(original)
    await discard
    expect(message).toHaveBeenCalledTimes(1)
    expect(usePreviewSelectionStore.getState().bySession.page).toBe(replacement)
  })

  it('rejects reentrant clears for the same page', async () => {
    queue('one')
    await Promise.all([discardBrowserSelections('page'), discardBrowserSelections('page')])
    expect(message.mock.calls).toEqual([
      ['page', { v: 1, type: 'exit-picker' }],
      ['page', { v: 1, type: 'clear-selection-draft' }],
    ])
    expect(usePreviewSelectionStore.getState().bySession.page).toBeUndefined()
  })
})

it('preserves direct send with its annotated screenshot', () => {
  handleBrowserSelectionEvent('task', 'page', { type: 'selection', payload: { pageUrl: 'https://example.test/', element: { selector: '#x', tag: 'h1', classes: [] }, screenshot: { dataUrl: 'data:image/png;base64,AAAA' } } })
  expect(sendMessage).toHaveBeenCalledWith('task', expect.any(String), [expect.objectContaining({ quote: '#x' })], expect.objectContaining({ hideDisplayContent: true }))
  expect(usePreviewSelectionStore.getState().bySession.page).toBeUndefined()
})

it('caps the queue, rearms after cancel, and drops only the navigated page draft', () => {
  const payload = { pageUrl: '', delivery: 'queue', element: { selector: '#x', tag: 'h1', classes: [] } }
  handleBrowserSelectionEvent('task', 'other', { type: 'selection', payload })
  for (let index = 0; index <= MAX_PREVIEW_SELECTIONS; index += 1) handleBrowserSelectionEvent('task', 'page', { type: 'selection', payload })
  expect(usePreviewSelectionStore.getState().bySession.page?.items).toHaveLength(MAX_PREVIEW_SELECTIONS)
  expect(addToast).toHaveBeenCalledTimes(2)
  handleBrowserSelectionEvent('task', 'other', { type: 'picker-exited', reason: 'cancel-current' })
  expect(message).toHaveBeenLastCalledWith('other', expect.objectContaining({ type: 'enter-picker', mode: 'batch', label: 2 }))
  discardNavigatedBrowserSelections('page')
  expect(usePreviewSelectionStore.getState().bySession.page).toBeUndefined()
  expect(usePreviewSelectionStore.getState().bySession.other?.items).toHaveLength(1)
  expect(sendMessage).not.toHaveBeenCalled()
})


it('leaves continuation of persistent annotations to the host, without replacing its mode', () => {
  handleBrowserSelectionEvent('task', 'page', { type: 'selection', persistent: true, payload: {
    pageUrl: '', delivery: 'queue', element: { selector: '#x', tag: 'h1', classes: [] },
  } })
  expect(usePreviewSelectionStore.getState().bySession.page?.items).toHaveLength(1)
  expect(message).not.toHaveBeenCalled()
})


it('ends picking and rolls back a rejected extra item when an already-full queue receives another annotation', async () => {
  for (let index = 0; index < MAX_PREVIEW_SELECTIONS; index++) {
    usePreviewSelectionStore.getState().add('page', { pageUrl: '', element: { selector: '#old', nthPath: 'h1', tag: 'h1', classes: [], boundingBox: { x: 0, y: 0, w: 1, h: 1 }, computedStyles: {} } })
  }
  handleBrowserSelectionEvent('task', 'page', { type: 'selection', persistent: true, payload: {
    pageUrl: '', delivery: 'queue', draftItemId: 'rejected-item', element: { selector: '#extra', tag: 'h1', classes: [] },
  } })
  expect(usePreviewSelectionStore.getState().bySession.page?.items).toHaveLength(MAX_PREVIEW_SELECTIONS)
  expect(message).toHaveBeenCalledWith('page', { v: 1, type: 'exit-picker' })
  await vi.waitFor(() => expect(message).toHaveBeenCalledWith('page', { v: 1, type: 'undo-selection', itemId: 'rejected-item' }))
  expect(addToast).toHaveBeenCalledTimes(1)
  expect(sendMessage).not.toHaveBeenCalled()
})


it('still attempts rollback after a failed exit and reports cleanup failure without clearing the accepted batch', async () => {
  for (let index = 0; index < MAX_PREVIEW_SELECTIONS; index++) {
    usePreviewSelectionStore.getState().add('page', { pageUrl: '', element: { selector: '#old', nthPath: 'h1', tag: 'h1', classes: [], boundingBox: { x: 0, y: 0, w: 1, h: 1 }, computedStyles: {} } })
  }
  message.mockRejectedValueOnce(new Error('closed page'))
  handleBrowserSelectionEvent('task', 'page', { type: 'selection', persistent: true, payload: {
    delivery: 'queue', draftItemId: 'extra', element: { selector: '#extra', tag: 'h1', classes: [] },
  } })
  await vi.waitFor(() => expect(message).toHaveBeenCalledWith('page', { v: 1, type: 'undo-selection', itemId: 'extra' }))
  expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('closed page') }))
  expect(usePreviewSelectionStore.getState().bySession.page?.items).toHaveLength(MAX_PREVIEW_SELECTIONS)
})
