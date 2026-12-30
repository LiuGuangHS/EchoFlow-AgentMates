import { t } from '../../i18n'
import { connectionSignal } from '../../api/connectionLifetime'
import type { HostMessage } from '../../preview-agent/protocol'
import { useChatStore } from '../../stores/chatStore'
import {
  MAX_PREVIEW_SELECTIONS, usePreviewSelectionStore, type PreviewSelectionDraft, type SelectionDeliveryIssue, type SelectionOperation,
} from '../../stores/previewSelectionStore'
import { useUIStore } from '../../stores/uiStore'
import type { PreviewPickerMessage } from '../desktopHost/types'
import { buildSelectionBatchMessage, buildSelectionDirectMessage, type SelectionPayload } from '../selectionComposer'
import { buildPreviewPickerMessage } from '../previewSelectionPicker'
import { workspaceBrowserHost } from './browserHost'

function reportCleanup(error: unknown) {
  useUIStore.getState().addToast({
    type: 'error', message: t('browser.selection.cleanupFailed', { reason: error instanceof Error ? error.message : String(error) }),
  })
}

async function endPicker(browserTabId: string, rejectedItemId?: string): Promise<void> {
  try { await pickerCommand(browserTabId, { v: 1, type: 'exit-picker' }) } catch (error) { reportCleanup(error) }
  // Even if exit failed, try to roll back the extra optimistic edit. Accepted
  // draft items stay intact and the user sees any host failure explicitly.
  if (rejectedItemId) {
    try { await pickerCommand(browserTabId, { v: 1, type: 'undo-selection', itemId: rejectedItemId }) } catch (error) { reportCleanup(error) }
  }
}

function sendToChat(submit: () => void | false): SelectionDeliveryIssue | undefined {
  try {
    return submit() === false ? 'refused' : undefined
  } catch {
    // A transport can fail after the write. Keep the selection for review.
    return 'uncertain'
  }
}

function sendDirect(sessionId: string, payload: SelectionPayload) {
  const selection = buildSelectionDirectMessage(payload)
  const attachments = payload.screenshot?.dataUrl ? [{
    type: 'image' as const, name: selection.displayName, mimeType: 'image/png',
    data: payload.screenshot.dataUrl, note: selection.note, quote: payload.element.selector,
  }] : []
  return sendToChat(() => useChatStore.getState().sendMessage(sessionId, selection.modelText, attachments, {
    displayContent: selection.displayName, displayAttachments: attachments, hideDisplayContent: attachments.length > 0,
  }))
}

// Drafts are keyed by the native page identity, so two pages of one task never
// share element ids, undo commands, or screenshots. They survive UI remounts.
export function handleBrowserSelectionEvent(sessionId: string, browserTabId: string, message: unknown): void {
  if (typeof message !== 'object' || message === null) return
  const parsed = message as { type?: string, reason?: string, persistent?: boolean, payload?: SelectionPayload }
  const drafts = usePreviewSelectionStore.getState()
  if (parsed.type === 'picker-exited') {
    const draft = drafts.bySession[browserTabId]
    if (parsed.reason === 'cancel-current' && draft?.items.length) {
      void pickerCommand(browserTabId, buildPreviewPickerMessage('batch', draft.nextNumber)).catch(reportCleanup)
    }
    return
  }
  const payload = parsed.payload
  if (parsed.type !== 'selection' || !payload || !payload.element) return
  if (payload.delivery === 'queue') {
    if (!drafts.add(browserTabId, payload)) {
      // An in-flight selection can arrive after the queue reached its cap.
      // End picking and revert only this rejected item's optimistic page edit.
      void endPicker(browserTabId, payload.draftItemId)
      useUIStore.getState().addToast({ type: 'info', message: t('browser.selection.limitReached', { count: MAX_PREVIEW_SELECTIONS }) })
      return
    }
    const draft = usePreviewSelectionStore.getState().bySession[browserTabId]!
    if (draft.items.length < MAX_PREVIEW_SELECTIONS && !parsed.persistent) {
      void pickerCommand(browserTabId, buildPreviewPickerMessage('batch', draft.nextNumber)).catch(reportCleanup)
    } else if (draft.items.length >= MAX_PREVIEW_SELECTIONS) {
      if (parsed.persistent) void endPicker(browserTabId)
      useUIStore.getState().addToast({ type: 'info', message: t('browser.selection.limitReached', { count: MAX_PREVIEW_SELECTIONS }) })
    }
    return
  }
  const issue = sendDirect(sessionId, payload)
  if (issue) {
    const kept = drafts.add(browserTabId, payload, issue)
    void endPicker(browserTabId, kept ? undefined : payload.draftItemId)
    return
  }
  if (payload.draftItemId) {
    void pickerCommand(browserTabId, {
      v: 1, type: 'commit-selection-draft', itemIds: [payload.draftItemId],
    }).catch(reportCleanup)
  }
}

async function pickerCommand(page: string, command: PreviewPickerMessage & HostMessage) {
  const result = await workspaceBrowserHost.message(page, command)
  if (!result.ok) throw new Error(t('workspace.browser.unavailableTitle'))
}

async function changeDraft(
  page: string,
  operation: SelectionOperation,
  draft: PreviewSelectionDraft | undefined,
  isCurrent: () => boolean,
  perform: (draft: PreviewSelectionDraft, valid: () => boolean) => Promise<boolean>,
) {
  const signal = connectionSignal()
  const valid = () => !signal.aborted && isCurrent() && usePreviewSelectionStore.getState().bySession[page] === draft
  const { pending } = usePreviewSelectionStore.getState()
  if (!draft?.items.length || pending[page] || !valid()) return false
  const release = () => {
    const next = { ...usePreviewSelectionStore.getState().pending }
    delete next[page]
    usePreviewSelectionStore.setState({ pending: next })
  }
  signal.addEventListener('abort', release, { once: true })
  usePreviewSelectionStore.setState({ pending: { ...pending, [page]: operation } })
  try {
    return await perform(draft, valid)
  } catch (error) {
    if (!signal.aborted && isCurrent()) {
      useUIStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }
    return false
  } finally {
    signal.removeEventListener('abort', release)
    if (!signal.aborted) release()
  }
}

export async function discardBrowserSelections(
  browserTabId: string,
  draft = usePreviewSelectionStore.getState().bySession[browserTabId],
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  return changeDraft(browserTabId, 'clear', draft, isCurrent, async (_, valid) => {
    for (const type of ['exit-picker', 'clear-selection-draft'] as const) {
      await pickerCommand(browserTabId, { v: 1, type })
      if (!valid()) return false
    }
    usePreviewSelectionStore.getState().clear(browserTabId)
    return true
  })
}

export async function undoBrowserSelection(
  browserTabId: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const current = usePreviewSelectionStore.getState().bySession[browserTabId]
  await changeDraft(browserTabId, 'undo', current, isCurrent, async (draft, valid) => {
    const last = draft.items.at(-1)!
    if (draft.items.length === 1) {
      await pickerCommand(browserTabId, { v: 1, type: 'exit-picker' })
      if (!valid()) return false
    }
    await pickerCommand(browserTabId, { v: 1, type: 'undo-selection', itemId: last.id })
    usePreviewSelectionStore.getState().remove(browserTabId, [last])
    return true
  })
}

function sendDraft(sessionId: string, draft: PreviewSelectionDraft) {
  const first = draft.items[0]!
  if (draft.items.length === 1 && first.payload.delivery !== 'queue') return sendDirect(sessionId, first.payload)
  const batch = buildSelectionBatchMessage(draft.items)
  const attachments = draft.items.flatMap((entry, index) => {
    const data = entry.payload.screenshot?.dataUrl
    const item = batch.items[index]!
    return data ? [{ type: 'image' as const, name: item.displayName, mimeType: 'image/png', data, note: item.note, quote: item.selector, selectionNumber: entry.number }] : []
  })
  return sendToChat(() => useChatStore.getState().sendMessage(sessionId, batch.modelText, attachments, {
    displayContent: t('browser.selection.batchMessage', { count: draft.items.length }), displayAttachments: attachments,
  }))
}

export async function sendBrowserSelections(
  sessionId: string,
  browserTabId: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const current = usePreviewSelectionStore.getState().bySession[browserTabId]
  await changeDraft(browserTabId, 'send', current, isCurrent, async (draft, valid) => {
    await pickerCommand(browserTabId, { v: 1, type: 'exit-picker' })
    if (!valid()) return false
    const issue = sendDraft(sessionId, draft)
    if (issue) {
      const { bySession } = usePreviewSelectionStore.getState()
      if (bySession[browserTabId] === draft) {
        usePreviewSelectionStore.setState({ bySession: { ...bySession, [browserTabId]: { ...draft, deliveryIssue: issue } } })
      }
      return false
    }
    try {
      if (valid()) {
        await pickerCommand(browserTabId, {
          v: 1, type: 'commit-selection-draft', itemIds: draft.items.map(item => item.id),
        })
      }
    } finally {
      // Handed-off items belong to chat even if the page closed before its reply.
      usePreviewSelectionStore.getState().remove(browserTabId, draft.items)
    }
    return true
  })
}

export function discardNavigatedBrowserSelections(browserTabId: string): void {
  const items = usePreviewSelectionStore.getState().clear(browserTabId)
  if (items.length) useUIStore.getState().addToast({ type: 'warning', message: t('browser.selection.navigationDiscarded', { count: items.length }) })
}
