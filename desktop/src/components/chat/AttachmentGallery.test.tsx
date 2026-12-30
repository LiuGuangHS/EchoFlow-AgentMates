// @vitest-environment jsdom

import '@testing-library/jest-dom'
import { createRef, useRef, useState } from 'react'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserHost } from '../../lib/desktopHost/browserHost'
import { useOpenTargetStore, type OpenTarget } from '../../stores/openTargetStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'
import { AttachmentGallery, type AttachmentPreview } from './AttachmentGallery'
import { ConversationImageGalleryContext, type GalleryImage } from './conversationImageGallery'
import { QuestionAnswerInput } from './QuestionAnswerInput'

describe('AttachmentGallery', () => {
  const openPath = vi.fn()
  const openTarget = vi.fn()
  const previousTargets = useOpenTargetStore.getState()
  const previousHost = window.desktopHost

  afterEach(() => {
    useOpenTargetStore.setState(previousTargets)
    window.desktopHost = previousHost
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    openPath.mockResolvedValue(undefined)
    openTarget.mockResolvedValue(undefined)
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ toasts: [] })
    useOpenTargetStore.setState({
      targets: [
        { id: 'code', kind: 'ide', label: 'VS Code', icon: 'vscode', platform: 'darwin' },
        { id: 'finder', kind: 'file_manager', label: 'Finder', icon: 'finder', platform: 'darwin' },
      ],
      fetchedAt: Date.now(),
      loading: false,
      error: null,
      openTarget,
      getTargetsForPath: vi.fn().mockResolvedValue([
        { id: 'code', kind: 'ide', label: 'VS Code', icon: 'vscode', platform: 'darwin' },
        { id: 'system-default', kind: 'system_default', label: 'System default', icon: 'system', platform: 'darwin' },
        { id: 'finder', kind: 'file_manager', label: 'Finder', icon: 'finder', platform: 'darwin' },
      ]),
    })
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        shell: true,
      },
      shell: {
        ...browserHost.shell,
        openPath,
      },
    }
  })

  it('renders diff comments as note-first composer cards with side-aware locations', () => {
    const view = render(
      <AttachmentGallery
        variant="composer"
        attachments={[{
          id: 'diff-comment-1',
          type: 'file',
          name: 'a.ts',
          path: 'src/a.ts',
          lineStart: 11,
          lineEnd: 12,
          diffSide: 'new',
          hunkId: 'hunk-1',
          note: 'Use a shared helper',
          quote: 'const result = buildResult()\nreturn result',
        }]}
      />,
    )

    const card = view.getByTestId('diff-comment-card')
    expect(card.textContent).toContain('src/a.ts · new L11-L12')
    expect(card.textContent).toContain('Use a shared helper')
    expect(card.textContent).toContain('const result = buildResult() return result')
    expect(card.textContent?.indexOf('Use a shared helper')).toBeLessThan(
      card.textContent?.indexOf('const result = buildResult()') ?? -1,
    )
  })

  it('wraps unbroken review notes inside a narrow attachment card', () => {
    const note = 'CUSTOMER_CODE_'.repeat(20)
    const view = render(<AttachmentGallery variant="composer" attachments={[{
      id: 'comment', type: 'file', name: 'cart.ts', diffSide: 'old', lineStart: 11, note,
    }]} />)
    expect(view.getByText(note)).toHaveClass('[overflow-wrap:anywhere]')
    expect(view.getByTestId('diff-comment-card')).toHaveClass('min-w-[min(240px,100%)]')
  })

  it('renders a compact quote preview for selected workspace text', () => {
    render(
      <AttachmentGallery
        variant="composer"
        attachments={[{
          id: 'selection-1',
          type: 'file',
          name: 'App.tsx',
          path: 'src/App.tsx',
          lineStart: 10,
          lineEnd: 12,
          quote: 'const value = calculate(input)\nreturn value',
        }]}
      />,
    )

    expect(document.body.textContent).toContain('App.tsx:L10-L12')
    expect(document.body.textContent).toContain('const value = calculate(input) return value')
  })

  it.each(['composer', 'message'] as const)('shows Office annotation locations and requests in %s while retaining file actions', async (variant) => {
    const onRemove = vi.fn()
    const path = '/tmp/office-annotations/budget.xlsx'
    const view = render(
      <AttachmentGallery
        variant={variant}
        onRemove={variant === 'composer' ? onRemove : undefined}
        attachments={[{
          id: 'office-comment-1',
          type: 'file',
          name: 'budget.xlsx',
          path,
          note: 'Budget!B3\nChange the quantity to 5; keep the unit price unchanged.',
          quote: '3',
        }]}
      />,
    )

    // Office comments have no diffSide: their location and request used to disappear.
    expect(view.getByText(/Budget!B3/)).toHaveTextContent('Change the quantity to 5; keep the unit price unchanged.')
    expect(view.getByText('3')).toBeVisible()
    expect(view.queryByTestId('diff-comment-card')).not.toBeInTheDocument()
    if (variant === 'composer') {
      fireEvent.click(view.getByRole('button', { name: 'Remove budget.xlsx' }))
      expect(onRemove).toHaveBeenCalledWith('office-comment-1')
    } else {
      fireEvent.click(view.getByRole('button', { name: 'Open budget.xlsx' }))
      await waitFor(() => expect(openPath).toHaveBeenCalledWith(path))
      expect(view.getByRole('button', { name: 'Open with' })).toBeInTheDocument()
    }
  })

  it('keeps plain file chips on the one-line treatment', () => {
    render(
      <AttachmentGallery
        variant="composer"
        attachments={[{
          id: 'file-1',
          type: 'file',
          name: 'README.md',
          path: 'README.md',
        }]}
      />,
    )

    expect(document.body.textContent).toContain('README.md')
    expect(document.body.textContent).not.toContain(':L')
  })

  it.each([
    ['report.pdf', 'PDF', 'pdf'],
    ['brief.docx', 'DOCX', 'docx'],
    ['budget.xlsx', 'XLSX', 'xlsx'],
    ['launch.pptx', 'PPTX', 'pptx'],
    ['sources.zip', 'ZIP', 'zip'],
    ['notes.md', 'MD', 'markdown'],
  ])('renders a type-specific visual for %s', (name, extension, kind) => {
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name,
        }]}
      />,
    )

    expect(view.container.querySelector(`[data-file-extension="${extension}"]`)).toBeInTheDocument()
    expect(view.container.querySelector(`[data-file-type="${kind}"] svg`)).toBeInTheDocument()
  })

  it('opens an absolute desktop attachment with the system default app', async () => {
    const path = '/Users/example/Desktop/report.pdf'
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name: 'report.pdf',
          path,
        }]}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Open report.pdf' }))

    await waitFor(() => expect(openPath).toHaveBeenCalledWith(path))
  })

  it('keeps relative and pathless attachments non-interactive', () => {
    const view = render(
      <AttachmentGallery
        attachments={[
          { type: 'file', name: 'relative.md', path: 'docs/relative.md' },
          { type: 'file', name: 'detached.pdf' },
        ]}
      />,
    )

    expect(view.queryByRole('button', { name: 'Open relative.md' })).not.toBeInTheDocument()
    expect(view.queryByRole('button', { name: 'Open detached.pdf' })).not.toBeInTheDocument()
    expect(openPath).not.toHaveBeenCalled()
  })

  it('keeps absolute attachments non-interactive outside the desktop runtime', () => {
    window.desktopHost = browserHost
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name: 'report.pdf',
          path: '/Users/example/Desktop/report.pdf',
        }]}
      />,
    )

    expect(view.queryByRole('button', { name: 'Open report.pdf' })).not.toBeInTheDocument()
    expect(view.queryByRole('button', { name: 'Open with' })).not.toBeInTheDocument()
  })

  it('shows a localized toast when the local file cannot be opened', async () => {
    openPath.mockRejectedValueOnce(new Error('missing'))
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name: 'missing.pdf',
          path: '/Users/example/Desktop/missing.pdf',
        }]}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Open missing.pdf' }))

    await waitFor(() => {
      expect(useUIStore.getState().toasts.at(-1)?.message).toBe(
        'Could not open missing.pdf. The file may have been moved or deleted.',
      )
    })
  })

  it('reuses the Open With menu for IDE and file-manager destinations', async () => {
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name: 'notes.md',
          path: '/Users/example/Desktop/notes.md',
        }]}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Open with' }))

    expect(await view.findByText('Open in VS Code')).toBeInTheDocument()
    expect(view.getByText('Default application')).toBeInTheDocument()
    expect(view.getByText('Reveal in Finder')).toBeInTheDocument()
    expect(openPath).not.toHaveBeenCalled()
  })

  it('leaves the editor out for an attachment no editor can open', async () => {
    const view = render(
      <AttachmentGallery
        attachments={[{
          type: 'file',
          name: 'report.pdf',
          path: '/Users/example/Desktop/report.pdf',
        }]}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Open with' }))

    expect(await view.findByText('Default application')).toBeInTheDocument()
    expect(view.queryByText('Open in VS Code')).not.toBeInTheDocument()
  })

  describe('attachment menu ownership', () => {
    const a = { type: 'file' as const, name: 'A.pdf', path: '/fake/A.pdf' }
    const b = { type: 'file' as const, name: 'B.pdf', path: '/fake/B.pdf' }
    const target: OpenTarget = { id: 'system', kind: 'system_default', label: 'Default', icon: 'system', platform: 'linux' }

    function delayTargets() {
      let resolve!: (targets: OpenTarget[]) => void
      let reject!: (error: Error) => void
      const pending = new Promise<OpenTarget[]>((done, fail) => {
        resolve = done
        reject = fail
      })
      vi.mocked(useOpenTargetStore.getState().getTargetsForPath).mockReturnValueOnce(pending)
      return {
        finish: () => act(async () => { resolve([target]) }),
        fail: () => act(async () => { reject(new Error('unavailable')) }),
      }
    }

    it.each(['first', 'last'])('opens only B when A resolves %s and restores B on selection', async (order) => {
      const first = delayTargets()
      const second = delayTargets()
      const view = render(<AttachmentGallery attachments={[a, b]} />)
      const [openA, openB] = view.getAllByRole('button', { name: 'Open with' })
      fireEvent.click(openA!)
      fireEvent.click(openB!)
      if (order === 'first') {
        await first.finish()
        expect(view.queryByRole('menu')).toBeNull()
      }
      await second.finish()
      if (order === 'last') await first.finish()
      const item = view.getByRole('menuitem', { name: 'Default application' })
      expect(item).toHaveFocus()
      fireEvent.click(item)
      expect(openTarget.mock.calls).toEqual([['system', b.path]])
      expect(openPath).not.toHaveBeenCalled()
      expect(openB).toHaveFocus()
    })

    it('keeps a dismissed B closed after A resolves', async () => {
      const first = delayTargets()
      const view = render(<AttachmentGallery attachments={[a, b]} />)
      const [openA, openB] = view.getAllByRole('button', { name: 'Open with' })
      fireEvent.click(openA!)
      fireEvent.click(openB!)
      fireEvent.keyDown(await view.findByRole('menu'), { key: 'Escape' })
      await first.finish()
      expect(view.queryByRole('menu')).toBeNull()
      expect(openB).toHaveFocus()
      expect(openTarget).not.toHaveBeenCalled()
    })

    it.each(['escape', 'toggle', 'outside', 'tab', 'scroll', 'hidden', 'unmount'])('cancels pending targets on %s', async (action) => {
      const request = delayTargets()
      const view = render(<AttachmentGallery attachments={[a]} />)
      const trigger = view.getByRole('button', { name: 'Open with' })
      trigger.focus()
      fireEvent.click(trigger)
      if (action === 'escape') fireEvent.keyDown(trigger, { key: 'Escape' })
      if (action === 'toggle') fireEvent.click(trigger)
      if (action === 'outside') fireEvent.mouseDown(document.body)
      if (action === 'tab') act(() => view.getByRole('button', { name: 'Open A.pdf' }).focus())
      if (action === 'scroll') fireEvent.scroll(window)
      if (action === 'hidden') {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
        fireEvent(document, new Event('visibilitychange'))
        hidden.mockRestore()
      }
      if (action === 'unmount') view.unmount()
      await request.finish()
      expect(view.queryByRole('menu')).toBeNull()
      expect(openTarget).not.toHaveBeenCalled()
      if (action === 'escape') expect(trigger).toHaveFocus()
    })

    it.each(['removed', 'changed path', 'empty', 'session', 'hidden panel'])('discards a pending request after %s even if A returns', async (change) => {
      const request = delayTargets()
      const original = <AttachmentGallery key="main" attachments={[a, b]} />
      const view = render(original)
      fireEvent.click(view.getAllByRole('button', { name: 'Open with' })[0]!)
      if (change === 'removed') view.rerender(<AttachmentGallery key="main" attachments={[b]} />)
      if (change === 'changed path') view.rerender(<AttachmentGallery key="main" attachments={[{ ...a, path: '/other/A.pdf' }, b]} />)
      if (change === 'empty') view.rerender(<AttachmentGallery key="main" attachments={[]} />)
      if (change === 'session') view.rerender(<AttachmentGallery key="side" attachments={[a, b]} />)
      if (change === 'hidden panel') {
        await act(async () => { view.container.setAttribute('inert', '') })
        view.container.removeAttribute('inert')
      }
      view.rerender(original)
      await request.finish()
      expect(view.queryByRole('menu')).toBeNull()
      expect(openTarget).not.toHaveBeenCalled()
    })

    it('invalidates the request when same-name files swap places under a reused button', async () => {
      const other = { ...a, path: '/other/A.pdf' }
      const request = delayTargets()
      const view = render(<AttachmentGallery attachments={[a, other]} />)
      fireEvent.click(view.getAllByRole('button', { name: 'Open with' })[0]!)
      view.rerender(<AttachmentGallery attachments={[other, a]} />)
      await request.finish()
      expect(view.queryByRole('menu')).toBeNull()
      expect(openTarget).not.toHaveBeenCalled()
    })

    it('closes a detached menu and moves focus to the remaining trigger', async () => {
      const view = render(<AttachmentGallery attachments={[a, b]} />)
      fireEvent.click(view.getAllByRole('button', { name: 'Open with' })[0]!)
      const stale = await view.findByRole('menuitem', { name: 'Default application' })
      view.rerender(<AttachmentGallery attachments={[b]} />)
      fireEvent.click(stale)
      expect(openTarget).not.toHaveBeenCalled()
      expect(view.queryByRole('menu')).toBeNull()
      expect(view.getByRole('button', { name: 'Open with' })).toHaveFocus()
    })

    it('guards the action even before a hidden panel can dismiss its portal', async () => {
      const view = render(<AttachmentGallery attachments={[a]} />)
      fireEvent.click(view.getByRole('button', { name: 'Open with' }))
      const item = await view.findByRole('menuitem', { name: 'Default application' })
      view.container.hidden = true
      fireEvent.click(item)
      expect(openTarget).not.toHaveBeenCalled()
      expect(openPath).not.toHaveBeenCalled()
      expect(view.queryByRole('menu')).toBeNull()
    })

    it('closes a visible menu when its mounted source is hidden', async () => {
      const view = render(<AttachmentGallery attachments={[a]} />)
      fireEvent.click(view.getByRole('button', { name: 'Open with' }))
      await view.findByRole('menu')
      await act(async () => { view.container.style.display = 'none' })
      expect(view.queryByRole('menu')).toBeNull()
    })

    it('ignores superseded failures, reports the current failure once and allows retry', async () => {
      const first = delayTargets()
      const second = delayTargets()
      const view = render(<AttachmentGallery attachments={[a, b]} />)
      const [openA, openB] = view.getAllByRole('button', { name: 'Open with' })
      fireEvent.click(openA!)
      fireEvent.click(openB!)
      await first.fail()
      expect(useUIStore.getState().toasts).toHaveLength(0)
      await second.fail()
      expect(useUIStore.getState().toasts.map(({ message }) => message)).toEqual([
        'Could not open B.pdf. The file may have been moved or deleted.',
      ])
      expect(view.queryByRole('menu')).toBeNull()
      vi.mocked(useOpenTargetStore.getState().getTargetsForPath).mockResolvedValueOnce([])
      fireEvent.click(openB!)
      fireEvent.click(await view.findByRole('menuitem', { name: 'Default application' }))
      expect(openPath.mock.calls).toEqual([[b.path]])
      expect(openTarget).not.toHaveBeenCalled()
    })
  })

  it('removes a quoted workspace attachment by id', () => {
    const onRemove = vi.fn()

    const view = render(
      <AttachmentGallery
        variant="composer"
        onRemove={onRemove}
        attachments={[{
          id: 'selection-1',
          type: 'file',
          name: 'App.tsx',
          path: 'src/App.tsx',
          lineStart: 10,
          quote: 'const value = 1',
        }]}
      />,
    )

    fireEvent.click(view.getByRole('button', { name: 'Remove App.tsx' }))

    expect(onRemove).toHaveBeenCalledWith('selection-1')
  })

  it('shows a compact element chip for annotated selection images and exposes the note on hover', () => {
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={[{
          id: 'preview-selection',
          type: 'image',
          name: '<h1>',
          data: 'data:image/png;base64,AAAA',
          note: '这个标题更轻一点',
        }]}
      />,
    )

    expect(view.getByRole('button', { name: 'Open <h1>' })).toBeTruthy()
    const noteChip = view.getByLabelText('Selection note: 这个标题更轻一点')
    expect(noteChip.textContent).toContain('<h1>')
    expect(noteChip.getAttribute('title')).toBe('这个标题更轻一点')

    // The note used to be a sibling span kept in the DOM and revealed by
    // `group-hover/selection:` classes. It is now the shared `Tooltip`, which
    // mounts into a portal only while hovered/focused — so the assertions moved
    // from "present but CSS-hidden" to "appears on pointer enter".
    expect(view.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(noteChip)

    const tooltip = view.getByRole('tooltip')
    expect(noteChip).toHaveAttribute('aria-describedby', tooltip.id)
    // Was the literal '修改内容': the heading was hard-coded Chinese and so
    // rendered untranslated under every locale. This suite runs under `en`.
    expect(tooltip).toHaveTextContent('Requested changes')
    expect(tooltip).toHaveTextContent('这个标题更轻一点')

    fireEvent.mouseLeave(noteChip)
    expect(view.queryByRole('tooltip')).toBeNull()
  })

  it('groups numbered selection screenshots into one compact batch mosaic', () => {
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={[
          {
            id: 'selection-1',
            type: 'image',
            name: '<h1>',
            data: 'data:image/png;base64,AAAA',
            note: 'Make the title lighter',
            selectionNumber: 1,
          },
          {
            id: 'selection-3',
            type: 'image',
            name: '<button>',
            data: 'data:image/png;base64,BBBB',
            note: 'Increase emphasis',
            selectionNumber: 3,
          },
        ]}
      />,
    )

    expect(view.getByTestId('preview-selection-batch')).toHaveAttribute('aria-label', '2 selected page changes')
    expect(view.getByRole('button', { name: 'Selected element 1: <h1>' })).toHaveAttribute('data-selection-number', '1')
    expect(view.getByRole('button', { name: 'Selected element 3: <button>' })).toHaveAttribute('data-selection-number', '3')
    expect(view.getByText('Make the title lighter')).toBeInTheDocument()
    expect(view.queryByRole('button', { name: 'Open <h1>' })).not.toBeInTheDocument()
  })

  it('keeps one ordinary message image readable at its natural aspect ratio and opens it', async () => {
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={[{
          id: 'image-1',
          type: 'image',
          name: 'single.png',
          data: 'data:image/png;base64,AAAA',
        }]}
      />,
    )

    const button = view.getByRole('button', { name: 'Open single.png' })
    const image = button.querySelector('img')
    expect(image).toHaveClass('max-h-[340px]', 'w-full', 'max-w-[360px]')
    expect(image).not.toHaveClass('h-28', 'w-28')

    fireEvent.click(button)
    expect(await view.findByText('1 / 1')).toBeInTheDocument()
  })

  it.each([2, 5])('keeps %i ordinary message images in a bounded thumbnail gallery and opens the selected image', async (imageCount) => {
    const attachments = Array.from({ length: imageCount }, (_, index) => ({
      id: `image-${index + 1}`,
      type: 'image' as const,
      name: `image-${index + 1}.png`,
      data: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="hsl(${index * 60} 60% 50%)"/></svg>`)}`,
    }))
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={attachments}
      />,
    )

    const imageButtons = attachments.map(({ name }) =>
      view.getByRole('button', { name: `Open ${name}` }))
    const gallery = imageButtons[0]?.parentElement?.parentElement

    expect(gallery).toHaveClass('max-w-full', 'flex-wrap')
    for (const button of imageButtons) {
      expect(button.parentElement?.parentElement).toBe(gallery)
      expect(button.querySelector('img')).toHaveClass('h-28', 'w-28')
    }

    fireEvent.click(imageButtons[imageCount - 1]!)
    expect(await view.findByText(`${imageCount} / ${imageCount}`)).toBeInTheDocument()
  })

  it('keeps the surviving image compact when another image in the original multi-image set fails', () => {
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={[
          { id: 'image-1', type: 'image', name: 'missing.png', data: 'data:image/png;base64,AAAA' },
          { id: 'image-2', type: 'image', name: 'kept.png', data: 'data:image/png;base64,BBBB' },
        ]}
      />,
    )

    fireEvent.error(view.getByRole('img', { name: 'missing.png' }))

    expect(view.getByRole('img', { name: 'kept.png' })).toHaveClass('h-28', 'w-28')
  })

  describe('image selection identity', () => {
    const picture = (id: string) => ({
      id, type: 'image' as const, name: id + '.png', path: '/fake/' + id + '.png',
      previewUrl: 'data:image/png;base64,' + id.repeat(4),
    })
    const a = picture('A')
    const b = picture('B')
    const c = picture('C')

    describe('composer image removal', () => {
      const originalTouch = document.documentElement.getAttribute('data-touch-h5')
      afterEach(() => {
        if (originalTouch === null) document.documentElement.removeAttribute('data-touch-h5')
        else document.documentElement.setAttribute('data-touch-h5', originalTouch)
      })

      function Draft({ onRemove, initial = [a, b, c] }: { onRemove: (id: string) => void; initial?: AttachmentPreview[] }) {
        const [files, setFiles] = useState(initial)
        const editor = useRef<HTMLDivElement>(null)
        return <div>
          <div contentEditable aria-label="Queued" />
          {files.length > 0 && <div>
            <AttachmentGallery variant="composer" attachments={files} onFocusEditor={() => editor.current?.focus()} onRemove={id => {
              setFiles(items => items.filter(item => item.id !== id))
              onRemove(id)
            }} />
          </div>}
          <div ref={editor} contentEditable aria-label="Draft" />
        </div>
      }

      it('separates the always visible touch action from preview, including a failed thumbnail', async () => {
        document.documentElement.setAttribute('data-touch-h5', 'true')
        const user = userEvent.setup()
        const onRemove = vi.fn()
        const view = render(<Draft onRemove={onRemove} />)
        const open = view.getByRole('button', { name: 'Open B.png' })
        const remove = view.getByRole('button', { name: 'Remove B.png' })
        expect(remove).toHaveClass('h-11', 'w-11')
        expect(remove).not.toHaveClass('opacity-0')
        expect(open).not.toContainElement(remove)
        await user.click(open)
        expect(view.getByRole('dialog')).toHaveAccessibleName('B.png')
        expect(onRemove).not.toHaveBeenCalled()
        await user.keyboard('{Escape}')
        expect(open).toHaveFocus()
        await user.click(remove)
        expect(onRemove).toHaveBeenCalledExactlyOnceWith('B')
        expect(view.queryByRole('dialog')).toBeNull()
        fireEvent.error(view.getByAltText('C.png'))
        const fallback = view.getByRole('button', { name: 'Remove C.png' })
        expect(fallback).toHaveClass('h-11', 'w-11')
        await user.click(fallback)
        expect(onRemove.mock.calls).toEqual([['B'], ['C']])
        expect(openPath).not.toHaveBeenCalled()
      })

      it('moves keyboard focus to the next preview, previous preview and finally its own editor', async () => {
        const user = userEvent.setup()
        const onRemove = vi.fn()
        const view = render(<><Draft onRemove={vi.fn()} /><Draft onRemove={onRemove} /></>)
        const tray = within(view.getAllByTestId('composer-attachment-tray')[1]!)
        tray.getByRole('button', { name: 'Open B.png' }).focus()
        await user.tab()
        expect(tray.getByRole('button', { name: 'Remove B.png' })).toHaveFocus()
        await user.keyboard('{Enter}')
        expect(tray.getByRole('button', { name: 'Open C.png' })).toHaveFocus()
        await user.tab()
        await user.keyboard('[Space]')
        expect(tray.getByRole('button', { name: 'Open A.png' })).toHaveFocus()
        await user.tab()
        await user.keyboard('{Enter}')
        expect(view.getAllByLabelText('Draft')[1]).toHaveFocus()
        expect(onRemove.mock.calls).toEqual([['B'], ['C'], ['A']])
        expect(view.queryByRole('dialog')).toBeNull()
      })

      function Answer({ id, switchQuestion = false }: { id: string; switchQuestion?: boolean }) {
        const [removed, setRemoved] = useState(false)
        const composing = useRef(false)
        return <QuestionAnswerInput
          contextKey={removed && switchQuestion ? 'next' : id}
          active
          disabled={false}
          text={id}
          selected={false}
          images={removed ? [] : [a]}
          allowImages
          composing={composing}
          onChange={vi.fn()}
          onAppend={vi.fn()}
          onRemove={() => setRemoved(true)}
          onReading={vi.fn()}
          onSubmit={vi.fn()}
          onActivity={vi.fn()}
        />
      }

      it('keeps the last removal in the current answer and lets a tap leave the keyboard closed', async () => {
        window.desktopHost = browserHost
        document.documentElement.setAttribute('data-touch-h5', 'true')
        const user = userEvent.setup()
        const view = render(<><Answer id="First" /><Answer id="Second" /></>)
        const [first, second] = view.getAllByRole('button', { name: 'Remove A.png' })
        second!.focus()
        await user.keyboard('[Space]')
        expect(view.getByDisplayValue('Second')).toHaveFocus()
        await user.click(first!)
        expect(view.getByDisplayValue('First')).not.toHaveFocus()
      })

      it('does not transfer focus to a different question that reuses the same field', async () => {
        window.desktopHost = browserHost
        const view = render(<Answer id="First" switchQuestion />)
        const remove = view.getByRole('button', { name: 'Remove A.png' })
        remove.focus()
        fireEvent.click(remove)
        await Promise.resolve()
        expect(remove).not.toBeInTheDocument()
        expect(view.getByRole('textbox')).not.toHaveFocus()
      })

      it('removes only the chosen duplicate and skips a neighboring file without actions', async () => {
        const user = userEvent.setup()
        const onRemove = vi.fn()
        const duplicate = { ...a, id: b.id }
        const note = { type: 'file' as const, name: 'read-only.txt' }
        const view = render(<Draft initial={[a, duplicate, note, c]} onRemove={onRemove} />)
        view.getAllByRole('button', { name: 'Remove A.png' })[1]!.focus()
        await user.keyboard('{Enter}')
        expect(onRemove).toHaveBeenCalledExactlyOnceWith('B')
        expect(view.getByRole('button', { name: 'Open A.png' })).toBeVisible()
        expect(view.getByRole('button', { name: 'Open C.png' })).toHaveFocus()
      })

      it.each([true, false])('leaves deliberate focus changes alone and keeps read-only previews free of remove actions (last=%s)', async last => {
        const user = userEvent.setup()
        const other = createRef<HTMLButtonElement>()
        const view = render(<>
          <button type="button" ref={other}>Cancel</button>
          <Draft initial={last ? [b] : [a, b, c]} onRemove={() => other.current?.focus()} />
        </>)
        view.getByRole('button', { name: 'Remove B.png' }).focus()
        await user.keyboard('{Enter}')
        expect(view.queryByRole('button', { name: 'Remove B.png' })).toBeNull()
        expect(view.getByRole('button', { name: 'Cancel' })).toHaveFocus()
        view.rerender(<>
          <AttachmentGallery attachments={[a]} />
          <AttachmentGallery variant="composer" attachments={[b]} />
          <AttachmentGallery variant="composer" attachments={[{ ...c, id: undefined }]} onRemove={vi.fn()} />
        </>)
        expect(view.getAllByRole('button', { name: /^Open / })).toHaveLength(3)
        expect(view.queryByRole('button', { name: /^Remove / })).toBeNull()
      })

      it('does not request editor focus for an unfocused or hidden trigger', async () => {
        const onFocusEditor = vi.fn()
        function Gallery() {
          const [visible, setVisible] = useState(true)
          return visible && <AttachmentGallery variant="composer" attachments={[a]}
            onRemove={() => setVisible(false)} onFocusEditor={onFocusEditor} />
        }
        const view = render(<Gallery />)
        fireEvent.click(view.getByRole('button', { name: 'Remove A.png' }))
        await Promise.resolve()
        view.rerender(<Gallery key="hidden" />)
        const remove = view.getByRole('button', { name: 'Remove A.png' })
        remove.focus()
        view.container.setAttribute('aria-hidden', 'true')
        fireEvent.click(remove)
        await Promise.resolve()
        expect(onFocusEditor).not.toHaveBeenCalled()
      })
    })

    it('keeps B open, downloadable and focused after a preceding thumbnail fails', () => {
      const downloads: string[][] = []
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push([this.download, this.href])
      })
      const view = render(<AttachmentGallery variant="composer" attachments={[a, b, c]} />)
      const trigger = view.getByRole('button', { name: 'Open B.png' })
      trigger.focus()
      fireEvent.click(trigger)
      fireEvent.error(within(view.container).getByAltText('A.png'))
      expect(view.getByRole('dialog')).toHaveAccessibleName('B.png')
      expect(view.getByText('1 / 2')).toBeInTheDocument()
      fireEvent.click(view.getByRole('button', { name: 'Open in system app' }))
      fireEvent.click(view.getByRole('button', { name: 'Download image' }))
      expect(openPath.mock.calls).toEqual([[b.path]])
      expect(downloads).toEqual([[b.name, b.previewUrl]])
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(trigger).toHaveFocus()
    })

    it('tracks the navigated attachment through inserts, removals and reordering', () => {
      const view = render(<AttachmentGallery variant="composer" attachments={[a, b, c]} />)
      fireEvent.click(view.getByRole('button', { name: 'Open A.png' }))
      fireEvent.keyDown(document, { key: 'ArrowRight' })
      for (const list of [[b, c], [picture('D'), c, b], [c, a, { ...b }]]) {
        view.rerender(<AttachmentGallery variant="composer" attachments={list} />)
        expect(view.getByRole('dialog')).toHaveAccessibleName('B.png')
      }
      fireEvent.click(view.getByRole('button', { name: 'Previous image' }))
      view.rerender(<AttachmentGallery variant="composer" attachments={[b, c, a]} />)
      expect(view.getByRole('dialog')).toHaveAccessibleName('A.png')
      fireEvent.click(view.getByRole('button', { name: 'Open in system app' }))
      expect(openPath.mock.calls).toEqual([[a.path]])
    })

    it.each(['while viewing it', 'after navigating away'])('returns focus to a surviving thumbnail if the opener disappears %s', (when) => {
      const view = render(<AttachmentGallery variant="composer" attachments={[a, b, c]} />)
      const trigger = view.getByRole('button', { name: 'Open A.png' })
      trigger.focus()
      fireEvent.click(trigger)
      if (when === 'after navigating away') fireEvent.keyDown(document, { key: 'ArrowRight' })
      view.rerender(<AttachmentGallery variant="composer" attachments={[b, c]} />)
      if (when === 'after navigating away') fireEvent.keyDown(document, { key: 'Escape' })
      expect(view.queryByRole('dialog')).toBeNull()
      expect(view.getByRole('button', { name: 'Open B.png' })).toHaveFocus()
      expect(openPath).not.toHaveBeenCalled()
    })

    it.each(['removed', 'failed', 'path replaced', 'empty'])('closes on active image %s without selecting a neighbor or reopening', (change) => {
      const original = <AttachmentGallery variant="composer" attachments={[a, b, c]} />
      const view = render(original)
      fireEvent.click(view.getByRole('button', { name: 'Open B.png' }))
      const action = view.getByRole('button', { name: 'Open in system app' })
      if (change === 'failed') fireEvent.error(within(view.container).getByAltText('B.png'))
      if (change === 'removed') view.rerender(<AttachmentGallery variant="composer" attachments={[a, c]} />)
      if (change === 'path replaced') view.rerender(<AttachmentGallery variant="composer" attachments={[a, { ...b, path: '/other/B.png' }, c]} />)
      if (change === 'empty') view.rerender(<AttachmentGallery variant="composer" attachments={[]} />)
      expect(view.queryByRole('dialog')).toBeNull()
      fireEvent.click(action)
      expect(openPath).not.toHaveBeenCalled()
      view.rerender(original)
      expect(view.queryByRole('dialog')).toBeNull()
    })

    it.each(['composer', 'message', 'selection'])('opens the clicked %s file when previews share a URL', (variant) => {
      const attachments = [a, b].map((image, index) => ({
        ...image, previewUrl: a.previewUrl, selectionNumber: variant === 'selection' ? index + 1 : undefined,
      }))
      const view = render(<AttachmentGallery variant={variant === 'composer' ? 'composer' : 'message'} attachments={attachments} />)
      fireEvent.click(view.getByRole('button', { name: variant === 'selection' ? 'Selected element 2: B.png' : 'Open B.png' }))
      expect(view.getByRole('dialog')).toHaveAccessibleName('B.png')
      fireEvent.click(view.getByRole('button', { name: 'Open in system app' }))
      expect(openPath.mock.calls).toEqual([[b.path]])
    })

    it('keeps a shared preview usable when only the other thumbnail fails', () => {
      const view = render(<AttachmentGallery variant="composer" attachments={[a, { ...b, previewUrl: a.previewUrl }, c]} />)
      fireEvent.click(view.getByRole('button', { name: 'Open B.png' }))
      fireEvent.error(within(view.container).getByAltText('A.png'))
      expect(view.getByRole('dialog')).toHaveAccessibleName('B.png')
      expect(view.getByText('1 / 2')).toBeInTheDocument()
    })

    it('tracks a repeated legacy file by path and occurrence after an unrelated removal', () => {
      const first = { ...a, id: undefined }
      const second = { ...first, path: '/elsewhere/A.png' }
      const view = render(<AttachmentGallery attachments={[c, first, second, { ...second }]} />)
      fireEvent.click(view.getAllByRole('button', { name: 'Open A.png' })[2]!)
      expect(view.getByText('4 / 4')).toBeInTheDocument()
      view.rerender(<AttachmentGallery attachments={[{ ...first }, { ...second }, { ...second }]} />)
      expect(view.getByText('3 / 3')).toBeInTheDocument()
      fireEvent.click(view.getByRole('button', { name: 'Open in system app' }))
      expect(openPath.mock.calls).toEqual([[second.path]])
    })

    it('preserves the clicked original and subsequent navigation during asynchronous history merging', async () => {
      let resolve!: (images: GalleryImage[]) => void
      const history = new Promise<GalleryImage[]>((done) => { resolve = done })
      const getImages = vi.fn(() => history)
      const samePixels = { ...b, previewUrl: a.previewUrl }
      const view = render(
        <ConversationImageGalleryContext.Provider value={getImages}>
          <AttachmentGallery attachments={[a, samePixels, c]} />
        </ConversationImageGalleryContext.Provider>,
      )
      fireEvent.click(view.getByRole('button', { name: 'Open A.png' }))
      expect(view.getByRole('dialog')).toHaveAccessibleName('A.png')
      fireEvent.click(view.getByRole('button', { name: 'Open in system app' }))
      expect(openPath.mock.calls).toEqual([[a.path]])
      fireEvent.keyDown(document, { key: 'ArrowRight' })
      fireEvent.error(within(view.container).getByAltText('A.png'))
      await act(async () => resolve([a, c].map((image) => ({ ...image, src: image.previewUrl }))))
      expect(view.getByRole('dialog')).toHaveAccessibleName('C.png')
      expect(getImages).toHaveBeenCalledOnce()
    })
  })

  it('previews a path-only pasted image instead of a file chip', () => {
    const path = '/Users/nanmi/Desktop/6代码仓库.png'
    const view = render(
      <AttachmentGallery
        variant="message"
        attachments={[{ id: 'pasted-1', type: 'image', name: '6代码仓库.png', path }]}
      />,
    )

    const image = view.getByRole('img', { name: '6代码仓库.png' })
    expect(image).toHaveAttribute(
      'src',
      `http://127.0.0.1:3456/api/filesystem/file?path=${encodeURIComponent(path)}`,
    )
    expect(view.container.querySelector('[data-file-extension]')).not.toBeInTheDocument()
  })

  it('opens the path-only image preview in the gallery modal', async () => {
    const view = render(
      <AttachmentGallery
        variant="composer"
        attachments={[{ id: 'pasted-1', type: 'image', name: 'shot.png', path: '/Users/nanmi/Desktop/shot.png' }]}
      />,
    )

    const button = view.getByRole('button', { name: 'Open shot.png' })
    expect(button.querySelector('img')).toHaveClass('h-16', 'w-16')
    fireEvent.click(button)

    expect(await view.findByText('1 / 1')).toBeInTheDocument()
  })

  it('lets the gallery hand the path-backed image to the system app', async () => {
    const view = render(
      <AttachmentGallery
        variant="composer"
        attachments={[{ id: 'pasted-1', type: 'image', name: 'shot.png', path: '/Users/nanmi/Desktop/shot.png' }]}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: 'Open shot.png' }))

    fireEvent.click(await view.findByRole('button', { name: 'Open in system app' }))

    await waitFor(() => expect(openPath).toHaveBeenCalledWith('/Users/nanmi/Desktop/shot.png'))
  })

  it('offers no original to open for an image that has no file behind it', async () => {
    const view = render(
      <AttachmentGallery
        variant="composer"
        attachments={[{ id: 'inline-1', type: 'image', name: 'inline.png', previewUrl: 'data:image/png;base64,AAAA' }]}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: 'Open inline.png' }))

    await view.findByText('1 / 1')
    expect(view.queryByRole('button', { name: 'Open in system app' })).not.toBeInTheDocument()
  })

  it('falls back to the file card when a path-only image cannot be loaded', () => {
    const view = render(
      <AttachmentGallery
        attachments={[{ id: 'pasted-1', type: 'image', name: 'moved.png', path: '/Volumes/external/moved.png' }]}
      />,
    )

    fireEvent.error(view.getByRole('img', { name: 'moved.png' }))

    expect(view.queryByRole('img', { name: 'moved.png' })).not.toBeInTheDocument()
    expect(view.container.querySelector('[data-file-extension="PNG"]')).toBeInTheDocument()
  })

  it('keeps relative image paths on the file card', () => {
    const view = render(
      <AttachmentGallery
        attachments={[{ id: 'relative-1', type: 'image', name: 'diagram.png', path: 'docs/diagram.png' }]}
      />,
    )

    expect(view.queryByRole('img')).not.toBeInTheDocument()
    expect(view.container.querySelector('[data-file-extension="PNG"]')).toBeInTheDocument()
  })

  it('localizes diff sides and remove actions in Chinese', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const view = render(
      <AttachmentGallery
        variant="composer"
        onRemove={vi.fn()}
        attachments={[{
          id: 'diff-comment-zh',
          type: 'file',
          name: 'a.ts',
          path: 'src/a.ts',
          lineStart: 11,
          diffSide: 'new',
          note: '使用共享辅助函数',
        }]}
      />,
    )

    expect(view.getByTestId('diff-comment-card')).toHaveTextContent('src/a.ts · 新 L11')
    expect(view.getByRole('button', { name: '移除 a.ts' })).toBeInTheDocument()
  })
})

it.each(['composer', 'message'] as const)('labels a selected-text reference as text instead of a file in %s', (variant) => {
  useSettingsStore.setState({ locale: 'en' })
  const view = render(<AttachmentGallery variant={variant} attachments={[{ type: 'file', name: 'AI reply', quote: 'quoted text', referenceKind: 'chat-selection' }]} />)
  expect(view.getByText('Selected text')).toBeInTheDocument()
  expect(view.queryByText('File')).not.toBeInTheDocument()
})

/**
 * #1838: past a handful of selected-text references the composer's cards
 * wrapped onto row after row with nothing bounding them. The composer grew
 * until the transcript above it had no height left; at 20 cards in a 1280×820
 * window the editor and the send button went off the bottom as well.
 */
describe('composer attachment tray', () => {
  const selections = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: `selection-${index}`,
    type: 'file' as const,
    name: `AI reply ${index}`,
    referenceKind: 'chat-selection' as const,
    quote: `quoted text ${index}`,
  }))

  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  it('scrolls a long run of cards inside a capped tray instead of growing the composer', () => {
    const view = render(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={selections(20)} />)

    const tray = view.getByTestId('composer-attachment-tray')
    expect(tray.className).toMatch(/(^|\s)max-h-\[/)
    expect(tray).toHaveClass('overflow-y-auto')
    for (let index = 0; index < 20; index += 1) {
      expect(within(tray).getByRole('button', { name: `Remove AI reply ${index}` })).toBeInTheDocument()
    }
  })

  it('leaves the attachments of a sent message uncapped', () => {
    const view = render(<AttachmentGallery variant="message" attachments={selections(20)} />)

    expect(view.queryByTestId('composer-attachment-tray')).not.toBeInTheDocument()
  })

  describe('revealing a new card', () => {
    // jsdom has no layout. The stub puts the tray's visible box at 100–288px
    // and its cards two to a row on a 76px pitch, moved up by its scrollTop.
    const TRAY_TOP = 100
    const TRAY_BOTTOM = 288
    const originalRect = HTMLElement.prototype.getBoundingClientRect

    beforeEach(() => {
      HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
        const tray = this.closest<HTMLElement>('[data-testid="composer-attachment-tray"]')
        let box = { top: 0, bottom: 0 }
        if (tray === this) {
          box = { top: TRAY_TOP, bottom: TRAY_BOTTOM }
        } else if (tray && this.parentElement === tray) {
          const top = TRAY_TOP + 4 + Math.floor([...tray.children].indexOf(this) / 2) * 76 - tray.scrollTop
          box = { top, bottom: top + 68 }
        }
        return { left: 0, right: 0, width: 0, height: box.bottom - box.top, x: 0, y: box.top, toJSON: () => ({}), ...box } as DOMRect
      }
    })

    afterEach(() => {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    })

    function trackScrollTop(tray: HTMLElement) {
      let scrollTop = 0
      Object.defineProperty(tray, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value },
      })
    }

    it('scrolls a card added below the fold into view, and leaves the tray alone otherwise', () => {
      const attachments = selections(7)
      const view = render(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={attachments.slice(0, 2)} />)
      const tray = view.getByTestId('composer-attachment-tray')
      trackScrollTop(tray)

      // Cards 3 and 4 open the second row, still inside the tray.
      view.rerender(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={attachments.slice(0, 4)} />)
      expect(tray.scrollTop).toBe(0)

      // Card 7 opens a fourth row at 332–400px, 112px past the tray's edge.
      view.rerender(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={attachments} />)
      expect(tray.scrollTop).toBe(112)

      // Removing a card is not an addition to reveal, even when the card left
      // last (256–324px with the tray back at the top) is out of view.
      tray.scrollTop = 0
      view.rerender(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={attachments.slice(0, 6)} />)
      expect(tray.scrollTop).toBe(0)
    })

    it('reveals a file attached ahead of the references, not the last card', () => {
      const references = selections(6)
      const view = render(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={references} />)
      const tray = view.getByTestId('composer-attachment-tray')
      trackScrollTop(tray)
      tray.scrollTop = 80

      // The composer lists uploads before references, so a new upload lands in
      // the first row: at 24px, above the visible box while the tray is scrolled.
      const upload = { id: 'upload-1', type: 'file' as const, name: 'notes.md', path: '/repo/notes.md' }
      view.rerender(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={[upload, ...references]} />)

      expect(tray.scrollTop).toBe(4)
    })

    it('reveals a reference added again, which moves its card to the end', () => {
      const references = selections(6)
      const view = render(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={references} />)
      const tray = view.getByTestId('composer-attachment-tray')
      trackScrollTop(tray)

      // The store drops the earlier copy and appends the reference again: no new
      // id, but the first card is now the sixth, at 256–324px.
      view.rerender(<AttachmentGallery variant="composer" onRemove={vi.fn()} attachments={[...references.slice(1), references[0]!]} />)

      expect(tray.scrollTop).toBe(36)
    })
  })
})
