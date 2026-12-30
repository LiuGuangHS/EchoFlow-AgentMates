import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as clipboard from '@/lib/clipboard'
import { CopyButton } from './CopyButton'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('gives each successful copy a full 1500 ms, including a repeat click', async () => {
  vi.useFakeTimers()
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  render(<CopyButton text="sample" />)
  const button = screen.getByRole('button')
  await act(async () => { fireEvent.click(button) })
  act(() => { vi.advanceTimersByTime(1200) })
  await act(async () => { fireEvent.click(button) })
  expect(copy.mock.calls).toEqual([['sample'], ['sample']])
  act(() => { vi.advanceTimersByTime(1499) })
  expect(button).toHaveAccessibleName('Copied')
  act(() => { vi.advanceTimersByTime(1) })
  expect(button).toHaveAccessibleName('Copy')
})

it.each([true, false])('keeps only the latest copy result when a previous write resolves late (%s)', async ok => {
  const earlier = Promise.withResolvers<boolean>()
  vi.spyOn(clipboard, 'copyTextToClipboard').mockReturnValueOnce(earlier.promise).mockResolvedValueOnce(ok)
  render(<CopyButton text="sample" failedLabel="复制失败。" />)
  const button = screen.getByRole('button')
  fireEvent.click(button)
  await act(async () => { fireEvent.click(button) })
  await act(async () => earlier.resolve(!ok))
  expect(button).toHaveAttribute('title', ok ? 'Copied' : '复制失败。')
})

it('clears feedback on a new value and invalidates writes across an A-B-A change', async () => {
  const late = Promise.withResolvers<boolean>()
  vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValueOnce(true).mockReturnValueOnce(late.promise)
  const view = render(<CopyButton text="A" />)
  const button = screen.getByRole('button')
  await act(async () => { fireEvent.click(button) })
  expect(button).toHaveAccessibleName('Copied')
  view.rerender(<CopyButton text="B" />)
  expect(button).toHaveAccessibleName('Copy')
  fireEvent.click(button)
  view.rerender(<CopyButton text="A" />)
  view.rerender(<CopyButton text="B" />)
  await act(async () => late.resolve(true))
  expect(button).toHaveAccessibleName('Copy')
})

it('reports a rejected copy in the existing button and lets the user retry', async () => {
  vi.useFakeTimers()
  vi.spyOn(clipboard, 'copyTextToClipboard').mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(true)
  render(<CopyButton label="Copy path" text="/work" failedLabel="Copy failed." />)
  const button = screen.getByRole('button')
  await act(async () => { fireEvent.click(button) })
  expect(button).toHaveAccessibleName('Copy path')
  expect(button).toHaveTextContent('Copy failed.')
  expect(button).toHaveAccessibleDescription('Copy failed.')
  act(() => { vi.advanceTimersByTime(1000) })
  await act(async () => { fireEvent.click(button) })
  act(() => { vi.advanceTimersByTime(500) })
  expect(button).toHaveAccessibleName('Copied')
  expect(button).not.toHaveAttribute('aria-description')
  expect(button).toHaveAttribute('title', 'Copied')
})

it('does not start a feedback timer for a copy that completes after unmount', async () => {
  vi.useFakeTimers()
  const late = Promise.withResolvers<boolean>()
  vi.spyOn(clipboard, 'copyTextToClipboard').mockReturnValueOnce(late.promise)
  const view = render(<CopyButton text="sample" />)
  fireEvent.click(screen.getByRole('button'))
  view.unmount()
  await act(async () => late.resolve(true))
  expect(vi.getTimerCount()).toBe(0)
})

it('removes the temporary clipboard field even if the fallback throws', async () => {
  const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value() { throw new Error('denied') },
  })
  try {
    expect(await clipboard.copyTextToClipboard('private text')).toBe(false)
    expect(document.querySelector('textarea')).toBeNull()
  } finally {
    if (previous) Object.defineProperty(document, 'execCommand', previous)
    else Reflect.deleteProperty(document, 'execCommand')
  }
})

it('does not copy stale text via the fallback when an older browser write is rejected', async () => {
  const pending = Promise.withResolvers<void>()
  const writeText = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined)
  const fallback = vi.fn(() => true)
  const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
  Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback })
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  try {
    const stale = clipboard.copyTextToClipboard('previous')
    expect(await clipboard.copyTextToClipboard('current')).toBe(true)
    pending.reject(new Error('denied'))
    expect(await stale).toBe(false)
    expect(fallback).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
    if (previous) Object.defineProperty(document, 'execCommand', previous)
    else Reflect.deleteProperty(document, 'execCommand')
  }
})
