import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ComposerDropOverlay } from '@/components/chat/ComposerDropOverlay'
import { ComposerReferenceMenu } from '@/components/chat/ComposerReferenceMenu'
import { useComposerFileDrop } from '@/components/chat/useComposerFileDrop'
import type { ComposerAttachment } from '@/lib/composerAttachments'
import { browserHost } from '@/lib/desktopHost/browserHost'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function DropTarget({ onAttachments }: { onAttachments: (files: ComposerAttachment[]) => void }) {
  const panelRef = useRef<HTMLDivElement>(null)
  const { isDragActive, dragHandlers } = useComposerFileDrop({ panelRef, onAttachments })
  return (
    <div ref={panelRef} data-testid="panel" {...dragHandlers}>
      {isDragActive && (
        <ComposerDropOverlay testId="drop" title="松手添加文件" description="会以文件路径附加到当前输入。" />
      )}
      <ComposerReferenceMenu
        id="references"
        cwd="/fixture"
        browseReferences
        references={[]}
        actions={[{ key: 'file', label: 'notes.txt', onSelect: vi.fn() }]}
        onSelect={vi.fn()}
      />
      <textarea defaultValue="@notes" />
    </div>
  )
}

it('uses the theme glass fallbacks and keeps translated instructions inside a non-interactive hint', () => {
  render(<ComposerDropOverlay testId="drop" title="松手添加文件" description="会以文件路径附加到当前输入。" />)
  const overlay = screen.getByTestId('drop')
  expect(overlay).toHaveClass('glass-panel', 'composer-drop-overlay')
  expect(overlay.className).not.toMatch(/\b(?:bg-|backdrop-)/)
  expect(overlay).toHaveAttribute('aria-hidden', 'true')
  expect(overlay).toHaveClass('pointer-events-none', 'z-[var(--z-scrim)]')
  const hint = overlay.querySelector('.composer-drop-hint')
  expect(hint).toHaveTextContent('松手添加文件')
  expect(hint).toHaveTextContent('会以文件路径附加到当前输入。')
})

it('keeps references above the file drop target and clears the hint on leave', () => {
  const onAttachments = vi.fn()
  render(<DropTarget onAttachments={onAttachments} />)
  const input = screen.getByRole('textbox')
  input.focus()
  const dataTransfer = { types: ['Files'], files: [] }
  fireEvent.dragEnter(input, { dataTransfer })
  expect(screen.getByTestId('drop')).toBeVisible()
  expect(screen.getByRole('listbox').parentElement).toHaveClass('z-[var(--z-dropdown)]')
  expect(screen.getByRole('option', { name: 'notes.txt' })).toBeVisible()
  expect(input).toHaveFocus()
  fireEvent.dragLeave(input, { dataTransfer })
  expect(screen.queryByTestId('drop')).toBeNull()
  expect(onAttachments).not.toHaveBeenCalled()
  expect(input).toHaveFocus()
  expect(input).toHaveValue('@notes')
})

it('delivers a single dropped file once and keeps the draft editable', async () => {
  const onAttachments = vi.fn()
  render(<DropTarget onAttachments={onAttachments} />)
  const input = screen.getByRole('textbox')
  input.focus()
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' })
  const dataTransfer = { types: ['Files'], files: [file] }
  fireEvent.dragEnter(input, { dataTransfer })
  fireEvent.dragOver(input, { dataTransfer })
  expect(screen.getByTestId('drop')).toBeVisible()
  fireEvent.drop(input, { dataTransfer })
  expect(screen.queryByTestId('drop')).toBeNull()
  await waitFor(() => expect(onAttachments).toHaveBeenCalledOnce())
  expect(onAttachments).toHaveBeenCalledWith([expect.objectContaining({ name: 'notes.txt', type: 'file' })])
  expect(input).toHaveFocus()
  expect(input).toHaveValue('@notes')
  fireEvent.input(input, { target: { value: '@notes continued' } })
  expect(input).toHaveValue('@notes continued')
})

it('removes the hint on desktop cancellation without attaching a file or stealing focus', () => {
  const subscribe = vi.fn<typeof browserHost.webview.onDragDropEvent>().mockResolvedValue(vi.fn())
  vi.stubGlobal('desktopHost', {
    ...browserHost,
    kind: 'electron',
    isDesktop: true,
    webview: { ...browserHost.webview, onDragDropEvent: subscribe },
  })
  const onAttachments = vi.fn()
  render(<DropTarget onAttachments={onAttachments} />)
  const input = screen.getByRole('textbox')
  input.focus()
  vi.spyOn(screen.getByTestId('panel'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 120))
  const dispatch = subscribe.mock.calls[0]![0]
  act(() => dispatch({ payload: { type: 'enter', paths: ['/fixture/notes.txt'], position: { x: 20, y: 20 } } }))
  expect(screen.getByTestId('drop')).toBeVisible()
  act(() => dispatch({ payload: { type: 'cancel' } }))
  expect(screen.queryByTestId('drop')).toBeNull()
  expect(onAttachments).not.toHaveBeenCalled()
  expect(input).toHaveFocus()
  expect(input).toHaveValue('@notes')
})
