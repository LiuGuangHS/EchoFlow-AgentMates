import { useEffect, useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as clipboard from '@/lib/clipboard'
import { MarkdownRenderer } from './MarkdownRenderer'

const pending = new Map<string, () => void>()

vi.mock('shiki/engine/oniguruma', () => ({ createOnigurumaEngine: () => ({}) }))
vi.mock('shiki/wasm', () => ({ default: {} }))
vi.mock('react-shiki', () => ({
  ShikiHighlighter({ children }: { children: string }) {
    const [result, setResult] = useState('')
    useEffect(() => {
      pending.set(children, () => setResult(children))
    }, [children])
    return <pre data-testid="shiki-container">{result && <code>{result}</code>}</pre>
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  pending.clear()
})

it.each([
  ['indented', '    ', ''],
  ['quoted tilde', '> ', '~~~'],
  ['quoted backtick', '> ', '```'],
  ['list tilde', '   ', '~~~'],
  ['list backtick', '   ', '```'],
  ['plain tilde', '', '~~~'],
])('displays and copies the original %s code while growing, closing and finalizing', async (_, indent, fence) => {
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const source = 'echo "$x$" \\$y \\(z\\) $$a$$ <span data-math-id="math-0"></span>'
  const prefix = (indent === '   ' ? '1. example\n\n' : '') + (fence ? indent + fence + 'sh\n' : '') + indent
  const open = prefix + source
  const closed = open + (fence ? '\n' + indent + fence : '')
  const view = render(<MarkdownRenderer content={open} streaming />)
  for (const [content, streaming] of [[open, true], [closed, true], [closed, false]] as const) {
    view.rerender(<MarkdownRenderer content={content} streaming={streaming} />)
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(copy).toHaveBeenLastCalledWith(source)
    expect(view.container.querySelector('[data-code-viewer-content]')?.textContent).toBe(source)
    expect(view.container.querySelector('.katex')).toBeNull()
  }
})

it('keeps the focused copy action live when a block grows and prose follows it', async () => {
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const view = render(<MarkdownRenderer content={'> ```sh\n> echo'} streaming />)
  const button = screen.getByRole('button')
  button.focus()
  const complete = '> ```sh\n> echo "$x$"\n> ```\n> after'
  view.rerender(<MarkdownRenderer content={complete} streaming />)
  expect(document.activeElement).toBe(button)
  view.rerender(<MarkdownRenderer content={complete} />)
  expect(document.activeElement).toBe(button)
  await act(async () => { fireEvent.click(button) })
  expect(copy).toHaveBeenCalledWith('echo "$x$"')
  view.rerender(<MarkdownRenderer content="replacement" />)
  expect(button.isConnected).toBe(false)
  expect(screen.queryByRole('button')).toBeNull()
})

it('does not let a surrounding HTML copy attribute override the viewer clipboard', async () => {
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const content = '<div data-copy-code="wrong">\n\n~~~sh\necho "$x$"\n~~~\n\n</div>'
  render(<MarkdownRenderer content={content} />)
  await act(async () => { fireEvent.click(screen.getByRole('button')) })
  expect(copy.mock.calls).toEqual([['echo "$x$"']])
})

it('keeps streaming code current when asynchronous highlights finish out of order', async () => {
  vi.stubEnv('MODE', 'development')
  const block = (code: string, streaming = true) => (
    <MarkdownRenderer streaming={streaming} content={['```ts', code].join('\n') + (streaming ? '' : '\n```')} />
  )
  const { container, rerender } = render(block('let value'))
  const visible = () => {
    const layers = container.querySelectorAll('[data-highlight-engine]:not([aria-hidden="true"])')
    expect(layers).toHaveLength(1)
    return layers[0]!
  }
  await waitFor(() => expect(pending.has('let value')).toBe(true))
  await act(async () => pending.get('let value')!())
  expect(visible().getAttribute('data-highlight-engine')).toBe('shiki')
  rerender(block('let value ='))
  expect(visible().textContent).toBe('let value =')
  rerender(block('let value = 1'))
  await act(async () => pending.get('let value =')!())
  expect(visible().textContent).toBe('let value = 1')
  rerender(block('let value = 2', false))
  await act(async () => pending.get('let value = 2')!())
  await act(async () => pending.get('let value = 1')!())
  expect(visible().getAttribute('data-highlight-engine')).toBe('shiki')
  expect(visible().textContent).toBe('let value = 2')
})
