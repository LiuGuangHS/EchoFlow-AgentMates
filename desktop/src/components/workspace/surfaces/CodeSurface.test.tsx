import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Highlight } from 'prism-react-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { CodeSurface, workspaceCodeTokenStyle } from './CodeSurface'

const previewLineLimit = vi.hoisted(() => 20)
const highlightWorkspaceCodeMock = vi.hoisted(() => vi.fn())

// The real cap is 2000 lines; shrinking it keeps the truncation cases readable.
vi.mock('../WorkspaceCodeSurface', async (importOriginal) => ({
  ...await importOriginal<typeof import('../WorkspaceCodeSurface')>(),
  WORKSPACE_PREVIEW_LINE_LIMIT: previewLineLimit,
}))

vi.mock('../workspaceDiffHighlighter', () => ({
  highlightWorkspaceCode: highlightWorkspaceCodeMock,
}))

vi.mock('prism-react-renderer', async (importOriginal) => {
  const prism = await importOriginal<typeof import('prism-react-renderer')>()
  return { ...prism, Highlight: vi.fn(prism.Highlight) }
})

const ROW_HEIGHT = 20
const SURFACE_HEIGHT = 100

function makeFile(lineCount: number) {
  return Array.from({ length: lineCount }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n')
}

/**
 * jsdom has no layout: every rect is zero and `clientHeight` is always 0, so the
 * centring maths in the reveal effect would be unobservable. Patch the
 * prototypes before render — the effect reads them on mount, which is earlier
 * than anything the render body could stub.
 */
function stubSurfaceLayout(rowHeight = ROW_HEIGHT) {
  const originalRect = Element.prototype.getBoundingClientRect
  const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')

  Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element) {
    const line = Number(this.getAttribute('data-workspace-line-number'))
    const isRow = Number.isFinite(line) && line > 0
    const top = isRow ? line * rowHeight : 0
    const height = isRow ? rowHeight : SURFACE_HEIGHT
    return {
      top,
      height,
      bottom: top + height,
      left: 0,
      right: 0,
      width: 0,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect
  }
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get: () => SURFACE_HEIGHT,
  })

  return () => {
    Element.prototype.getBoundingClientRect = originalRect
    if (originalClientHeight) Object.defineProperty(Element.prototype, 'clientHeight', originalClientHeight)
    else delete (Element.prototype as { clientHeight?: number }).clientHeight
  }
}

function renderSurface(props: Partial<Parameters<typeof CodeSurface>[0]> = {}) {
  return render(
    <CodeSurface
      value={props.value ?? 'const a = 1\nconst b = 2\nconst c = 3'}
      language={props.language ?? 'typescript'}
      reveal={props.reveal}
      revealScroll={props.revealScroll}
      onAddLineComment={props.onAddLineComment ?? vi.fn()}
      onAddSelection={props.onAddSelection ?? vi.fn()}
    />,
  )
}

describe('CodeSurface', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.mocked(Highlight).mockClear()
    highlightWorkspaceCodeMock.mockReset()
    highlightWorkspaceCodeMock.mockResolvedValue({ engine: 'plain', tokensByLine: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('numbers every rendered line with a gutter button', () => {
    renderSurface()

    expect(screen.getByRole('button', { name: 'Comment line 1' })).toHaveTextContent('1')
    expect(screen.getByRole('button', { name: 'Comment line 3' })).toHaveTextContent('3')
    expect(screen.queryByRole('button', { name: 'Comment line 4' })).not.toBeInTheDocument()
    expect(screen.getByTestId('workspace-code').textContent).toContain('const c = 3')
  })

  it('keeps a keyboard focus ring around the gutter digits before and after selection', async () => {
    const user = userEvent.setup()
    renderSurface()
    const line = screen.getByRole('button', { name: 'Comment line 1' })
    const ring = ['focus-visible:outline-2', 'focus-visible:-outline-offset-2', 'focus-visible:outline-[var(--color-border-focus)]']

    await user.tab()
    expect(line).toHaveFocus()
    expect(line).toHaveAttribute('aria-pressed', 'false')
    expect(line).toHaveClass(...ring)

    await user.keyboard('{Enter}')
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.tab({ shift: true })
    expect(line).toHaveFocus()
    expect(line).toHaveAttribute('aria-pressed', 'true')
    expect(line).toHaveClass(...ring)
  })

  it('keeps the 13/22 code rhythm and centers revealed lines using its measured 22px rows', () => {
    const restore = stubSurfaceLayout(22)
    try {
      renderSurface({ value: makeFile(12), reveal: { line: 10, nonce: 9 } })
      const code = screen.getByTestId('workspace-code')
      expect(code.closest('pre')).toHaveClass('text-[13px]', 'leading-[22px]')
      expect(code.closest('[data-workspace-scroll-surface]')!.scrollTop).toBe(181)
    } finally {
      restore()
    }
  })

  it('caps a long preview and expands it on demand', async () => {
    renderSurface({ value: makeFile(previewLineLimit + 3) })

    expect(screen.getByTestId('workspace-code').textContent).toContain('const line20 = 20')
    expect(screen.getByTestId('workspace-code').textContent).not.toContain('const line21 = 21')
    expect(screen.getByText('Showing first 20 of 23 loaded lines.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show all loaded lines' }))

    await waitFor(() => {
      expect(screen.getByTestId('workspace-code').textContent).toContain('const line23 = 23')
    })
    expect(screen.getByText('Showing all 23 loaded lines.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Collapse preview' }))
    expect(screen.getByTestId('workspace-code').textContent).not.toContain('const line23 = 23')
  })

  it('keeps the preview toggle reachable outside wide lines and submits the final expanded line', () => {
    const onAddLineComment = vi.fn()
    renderSurface({ value: `${'x'.repeat(500)}\n${makeFile(previewLineLimit)}`, onAddLineComment })
    const scroller = screen.getByTestId('workspace-code').closest('[data-workspace-scroll-surface]')
    const toggle = screen.getByRole('button', { name: 'Show all loaded lines' })
    expect(scroller).not.toContainElement(toggle)
    toggle.focus()
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Collapse preview' })).toHaveFocus()
    const last = screen.getByRole('button', { name: 'Comment line 21' })
    fireEvent.click(last)
    const editor = screen.getByRole('textbox', { name: 'Review comment' })
    fireEvent.change(editor, { target: { value: 'last line' } })
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    expect(onAddLineComment).toHaveBeenCalledWith(21, 21, 'last line', 'const line20 = 20')
    expect(last).toHaveFocus()
  })

  it('keeps phone comments on expanded lines outside the scroller until submitted', () => {
    const onAddLineComment = vi.fn()
    render(
      <CodeSurface
        value={makeFile(previewLineLimit + 1)}
        language="text"
        onAddLineComment={onAddLineComment}
        renderPhoneSelection={comment => (
          <button onClick={() => comment?.(20, 21)}>Comment on selection</button>
        )}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Comment line 1' })).toBeNull()
    const expand = screen.getByRole('button', { name: 'Show all loaded lines' })
    expect(expand).toHaveClass('min-h-11')
    fireEvent.click(screen.getByRole('button', { name: 'Comment on selection' }))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(expand)
    expect(screen.getByTestId('workspace-code').querySelectorAll('[data-workspace-code-text]')).toHaveLength(21)
    fireEvent.click(screen.getByRole('button', { name: 'Comment on selection' }))
    const editor = screen.getByRole('textbox', { name: 'Review comment' })
    expect(editor.closest('[data-workspace-scroll-surface]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Collapse preview' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveClass('min-h-11', 'min-w-11')
    fireEvent.change(editor, { target: { value: 'last two lines' } })
    const submit = screen.getByRole('button', { name: 'Add comment' })
    expect(submit).toHaveClass('min-h-11', 'min-w-11')
    fireEvent.click(submit)
    expect(onAddLineComment).toHaveBeenCalledExactlyOnceWith(20, 21, 'last two lines', 'const line20 = 20\nconst line21 = 21')
    expect(screen.getByRole('button', { name: 'Collapse preview' })).toHaveClass('min-h-11')
  })

  it('leaves the expand control off a preview that fits', () => {
    renderSurface({ value: makeFile(previewLineLimit) })

    expect(screen.queryByRole('button', { name: 'Show all loaded lines' })).not.toBeInTheDocument()
  })

  it.each([
    ['one character over the line budget', '//'.padEnd(8_193, 'x')],
    ['a long line', '//'.padEnd(8_196, 'x')],
    ['a 20k line', '//'.padEnd(20_000, 'x')],
    ['a 100k line', '//'.padEnd(100_000, 'x')],
    ['30,001 characters including newlines', Array(5).fill('//'.padEnd(5_999, 'x')).join('\n') + 'xx'],
  ])('skips both highlighters and keeps the full text for %s', async (_, value) => {
    renderSurface({ value })
    await vi.dynamicImportSettled()

    expect(Highlight).toHaveBeenCalledTimes(0)
    expect(highlightWorkspaceCodeMock).toHaveBeenCalledTimes(0)
    const rows = screen.getByTestId('workspace-code').querySelectorAll('[data-workspace-line-number] > span')
    expect(Array.from(rows, row => row.textContent).join('\n')).toBe(value)
  })

  describe.each([999, 1_000, 1_001])('file comment boundaries at %i characters', (length) => {
    it.each([
      ['open', 'const head = 0', 'const a = 1;'.padEnd(length - 2) + '/*', 'comment'],
      ['close', '/*', 'x'.repeat(length - 2) + '*/', 'keyword'],
    ])('keeps the next line correct after a long %s delimiter', async (_, first, boundary, tone) => {
      const real = await vi.importActual<typeof import('../workspaceDiffHighlighter')>('../workspaceDiffHighlighter')
      highlightWorkspaceCodeMock.mockImplementationOnce(real.highlightWorkspaceCode)
      const value = [first, boundary, 'const next = 42', tone === 'comment' ? '*/' : 'const end = 3'].join('\n')
      renderSurface({ value })

      const checkRows = () => {
        const code = screen.getByTestId('workspace-code')
        const rows = code.querySelectorAll('[data-workspace-line-number] > span')
        expect(Array.from(rows, row => row.textContent).join('\n')).toBe(value)
        const next = rows[2]?.querySelector<HTMLElement>('span:not(:empty)')
        expect(next?.textContent).toMatch(/^const/)
        expect(next?.style.color).toBe(`var(--color-code-${tone})`)
      }
      expect(screen.getByTestId('workspace-code')).toHaveAttribute('data-highlight-engine', 'prism')
      checkRows()
      await act(async () => {
        await vi.dynamicImportSettled()
        await highlightWorkspaceCodeMock.mock.results[0]?.value
      })
      if (length === 999) expect(screen.getByTestId('workspace-code')).toHaveAttribute('data-highlight-engine', 'shiki')
      checkRows()
    })
  })

  it('highlights the visible budget boundary even with a long line below the fold', async () => {
    const visible = ['//'.padEnd(8_192, 'x'), ...Array(3).fill('//'.padEnd(7_263, 'y')), ...Array(16).fill('')].join('\n')
    expect(visible).toHaveLength(30_000)
    const longLine = 'z'.repeat(8_193)
    const onAddLineComment = vi.fn()
    renderSurface({ value: [visible, longLine, ''].join('\n'), onAddLineComment })
    expect(screen.getByTestId('workspace-code')).toHaveAttribute('data-highlight-engine', 'prism')
    await waitFor(() => expect(highlightWorkspaceCodeMock).toHaveBeenCalledWith({ value: visible, language: 'typescript' }))

    fireEvent.click(screen.getByRole('button', { name: 'Show all loaded lines' }))
    expect(screen.getByRole('button', { name: 'Comment line 22' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Comment line 21' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }))
    expect(onAddLineComment).toHaveBeenCalledWith(21, 21, 'note', longLine)
    expect(highlightWorkspaceCodeMock).toHaveBeenCalledTimes(1)
  })

  it('marks the revealed line and scrolls it to the middle of the surface', async () => {
    const restoreLayout = stubSurfaceLayout()
    try {
      const { container } = renderSurface({ value: makeFile(30), reveal: { line: 10, nonce: 1 } })
      const surface = container.firstElementChild as HTMLElement

      const revealed = screen.getByTestId('workspace-code').querySelector('[data-workspace-line-number="10"]')
      expect(revealed?.className).toContain('bg-[var(--color-brand-soft)]')
      expect(revealed?.className).toContain('shadow-[inset_2px_0_0_var(--color-brand)]')
      expect(screen.getByTestId('workspace-code')
        .querySelector('[data-workspace-line-number="9"]')?.className)
        .toContain('hover:bg-[var(--color-surface-hover)]')

      // row top (200) - surface top (0) - half the viewport (50) + half the row (10)
      await waitFor(() => {
        expect(surface.scrollTop).toBe(160)
      })
    } finally {
      restoreLayout()
    }
  })

  it('re-scrolls when the same line is revealed again under a new nonce', async () => {
    // #1146 follow-up: clicking `foo.ts:10` twice has to jump back to line 10 the
    // second time. The line alone is an unchanged effect dependency, so the nonce
    // is the only thing that can retrigger the scroll.
    const restoreLayout = stubSurfaceLayout()
    try {
      const { container, rerender } = render(
        <CodeSurface
          value={makeFile(30)}
          language="typescript"
          reveal={{ line: 10, nonce: 1 }}
          onAddLineComment={vi.fn()}
          onAddSelection={vi.fn()}
        />,
      )
      const surface = container.firstElementChild as HTMLElement
      await waitFor(() => {
        expect(surface.scrollTop).toBe(160)
      })

      // The user scrolls away, then clicks the same reference again.
      surface.scrollTop = 0
      rerender(
        <CodeSurface
          value={makeFile(30)}
          language="typescript"
          reveal={{ line: 10, nonce: 1 }}
          onAddLineComment={vi.fn()}
          onAddSelection={vi.fn()}
        />,
      )
      expect(surface.scrollTop).toBe(0)

      rerender(
        <CodeSurface
          value={makeFile(30)}
          language="typescript"
          reveal={{ line: 10, nonce: 2 }}
          onAddLineComment={vi.fn()}
          onAddSelection={vi.fn()}
        />,
      )
      await waitFor(() => {
        expect(surface.scrollTop).toBe(160)
      })
    } finally {
      restoreLayout()
    }
  })

  it('keeps a restored viewport while retaining the old reveal mark', async () => {
    const restoreLayout = stubSurfaceLayout()
    try {
      const { container } = renderSurface({ value: makeFile(30), reveal: { line: 10, nonce: 1 }, revealScroll: false })
      const surface = container.firstElementChild as HTMLElement
      surface.scrollTop = 40
      await act(async () => { await Promise.resolve() })
      expect(surface.scrollTop).toBe(40)
      expect(screen.getByTestId('workspace-code').querySelector('[data-workspace-line-number="10"]')?.className)
        .toContain('bg-[var(--color-brand-soft)]')
    } finally {
      restoreLayout()
    }
  })

  it('expands a truncated preview when the revealed line is past the fold', async () => {
    // The row the reference points at is not rendered at all while the preview is
    // capped, so the reveal has to lift the cap before it can mark anything.
    const revealLine = previewLineLimit + 5
    renderSurface({ value: makeFile(previewLineLimit + 10), reveal: { line: revealLine, nonce: 1 } })

    await waitFor(() => {
      expect(screen.getByTestId('workspace-code').textContent)
        .toContain(`const line${revealLine} = ${revealLine}`)
    })
    expect(screen.getByTestId('workspace-code')
      .querySelector(`[data-workspace-line-number="${revealLine}"]`)?.className)
      .toContain('bg-[var(--color-brand-soft)]')
  })

  it('collapses back to the cap when a reload replaces the file', async () => {
    const { rerender } = renderSurface({ value: makeFile(previewLineLimit + 3) })
    fireEvent.click(screen.getByRole('button', { name: 'Show all loaded lines' }))
    await waitFor(() => {
      expect(screen.getByTestId('workspace-code').textContent).toContain('const line23 = 23')
    })

    rerender(
      <CodeSurface
        value={`${makeFile(previewLineLimit + 3)}\n`}
        language="typescript"
        onAddLineComment={vi.fn()}
        onAddSelection={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: 'Show all loaded lines' })).toBeInTheDocument()
  })

  it('sends a gutter comment to the chat with the quoted line', async () => {
    const onAddLineComment = vi.fn()
    renderSurface({ onAddLineComment })

    fireEvent.click(screen.getByRole('button', { name: 'Comment line 2' }))
    const editor = await screen.findByPlaceholderText('Describe what should change here...')
    fireEvent.change(editor, { target: { value: 'rename this' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }))

    expect(onAddLineComment).toHaveBeenCalledWith(2, 2, 'rename this', 'const b = 2')
  })

  it('keeps a reverse Shift draft through composition and restores gutter focus after submit', () => {
    const onAddLineComment = vi.fn()
    renderSurface({ onAddLineComment })
    const anchor = screen.getByRole('button', { name: 'Comment line 3' })
    fireEvent.click(anchor)
    const editor = screen.getByRole('textbox')
    fireEvent.change(editor, { target: { value: '  修改  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment line 1' }), { shiftKey: true })
    fireEvent.compositionStart(editor)
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(editor, { key: 'Escape', isComposing: true })
    fireEvent.compositionEnd(editor)
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onAddLineComment).not.toHaveBeenCalled()
    expect(editor).toHaveValue('  修改  ')
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
    expect(onAddLineComment).toHaveBeenCalledWith(1, 3, '修改', 'const a = 1\nconst b = 2\nconst c = 3')
    expect(anchor).toHaveFocus()
  })

  it('clears the code draft on Escape or Cancel and returns to the original line', () => {
    const onAddLineComment = vi.fn()
    renderSurface({ onAddLineComment })
    const anchor = screen.getByRole('button', { name: 'Comment line 2' })
    fireEvent.click(anchor)
    const editor = screen.getByRole('textbox')
    fireEvent.change(editor, { target: { value: 'discard' } })
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(anchor).toHaveFocus()
    fireEvent.click(anchor)
    expect(screen.getByRole('textbox')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(anchor).toHaveFocus()
    expect(onAddLineComment).not.toHaveBeenCalled()
  })

  it('keeps keyboard focus on the selected gutter when highlighting finishes during a draft', async () => {
    const user = userEvent.setup()
    let finishHighlight!: () => void
    highlightWorkspaceCodeMock.mockReturnValueOnce(new Promise(resolve => {
      finishHighlight = () => resolve({ engine: 'shiki', tokensByLine: [[{ content: 'const a = 1' }]] })
    }))
    const { container } = renderSurface({ value: 'const a = 1', reveal: { line: 1, nonce: 1 } })
    await user.tab()
    await user.keyboard('{Enter}')
    await user.keyboard('draft')
    await user.tab({ shift: true })
    const line = screen.getByRole('button', { name: 'Comment line 1' })
    expect(line).toHaveFocus()

    const surface = container.firstElementChild as HTMLElement
    Object.defineProperty(surface, 'clientHeight', { value: 100 })
    surface.scrollTop = 40
    await act(async () => finishHighlight())
    expect(screen.getByTestId('workspace-code')).toHaveAttribute('data-highlight-engine', 'shiki')
    expect(surface.scrollTop).toBe(40)
    expect(line).toHaveFocus()
    expect(line).toHaveAttribute('aria-pressed', 'true')
    await user.tab()
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(screen.getByRole('textbox')).toHaveValue('draft')
    await user.keyboard('{Escape}')
    expect(line).toHaveFocus()
  })

  it('renders shiki tokens with their colour and weight, never a synthetic italic', async () => {
    highlightWorkspaceCodeMock.mockResolvedValue({
      engine: 'shiki',
      tokensByLine: [[{ content: 'const a = 1', color: '#ff0000', fontStyle: 3 }]],
    })

    await act(async () => {
      render(
        <CodeSurface
          value="const a = 1"
          language="typescript"
          onAddLineComment={vi.fn()}
          onAddSelection={vi.fn()}
        />,
      )
    })

    await waitFor(() => {
      expect(screen.getByTestId('workspace-code')).toHaveAttribute('data-highlight-engine', 'shiki')
    })
    const token = screen.getByTestId('workspace-code').querySelector('[data-workspace-token]')
    expect(token).toHaveStyle({ color: '#ff0000', fontWeight: '500' })
    expect((token as HTMLElement).style.fontStyle).toBe('')
  })
})

describe('workspaceCodeTokenStyle', () => {
  it('maps the shiki font-style bitmask onto CSS without italics', () => {
    expect(workspaceCodeTokenStyle({ content: 'a', color: '#111' }))
      .toEqual({ color: '#111', fontWeight: undefined })
    // CJK comments have no italic face; the italic bit is dropped on purpose.
    expect(workspaceCodeTokenStyle({ content: 'a', color: '#111', fontStyle: 1 }))
      .toEqual({ color: '#111', fontWeight: undefined })
    // Monospace tops out at medium.
    expect(workspaceCodeTokenStyle({ content: 'a', color: '#111', fontStyle: 2 }).fontWeight).toBe(500)
    expect(workspaceCodeTokenStyle({ content: 'a', color: '#111', fontStyle: 4 }))
      .toEqual({ color: '#111', fontWeight: undefined })
  })
})
