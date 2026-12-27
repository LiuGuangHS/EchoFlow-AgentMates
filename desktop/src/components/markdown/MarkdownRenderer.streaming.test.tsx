import { useEffect, useState } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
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
  vi.unstubAllEnvs()
  pending.clear()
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
