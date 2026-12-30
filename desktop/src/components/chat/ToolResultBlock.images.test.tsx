import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '@/stores/settingsStore'
import { quadrantPng } from '@/test/fixtures/png'
import { ToolResultBlock } from './ToolResultBlock'

const MARKER = Buffer.from('UNIQUE_IMAGE_PAYLOAD_MARKER').toString('base64')
const IMAGE_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: MARKER } }
const SVG_BLOCK = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
}

let counter = 0
let createObjectURL: ReturnType<typeof vi.fn>
const savedUrlMembers = {
  create: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
  revoke: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
}

function restoreUrlMember(name: 'createObjectURL' | 'revokeObjectURL', saved: PropertyDescriptor | undefined) {
  if (saved) Object.defineProperty(URL, name, saved)
  else delete (URL as unknown as Record<string, unknown>)[name]
}

beforeEach(() => {
  counter = 0
  useSettingsStore.setState({ locale: 'en' })
  createObjectURL = vi.fn(() => `blob:standalone-${(counter += 1)}`)
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  restoreUrlMember('createObjectURL', savedUrlMembers.create)
  restoreUrlMember('revokeObjectURL', savedUrlMembers.revoke)
})

it('previews only successful, identified standalone MCP results and keeps the original text through a retry', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(new Uint8Array(quadrantPng()), { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', request)
  const url = 'https://images.example.test/history.png?version=2'
  const text = 'Saved chart: ' + url
  const result = (toolName?: string, isError = false, standalone = true) => (
    <ToolResultBlock standalone={standalone} toolName={toolName} content={text} isError={isError} />
  )
  const mcp = 'mcp__shots__take'
  const action = () => screen.queryByRole('button', { name: 'View external image 1 of 1 from images.example.test' })
  const { container, rerender } = render(result())
  expect(action()).toBeNull()
  rerender(result('Bash'))
  expect(action()).toBeNull()
  rerender(result(mcp, true))
  expect(action()).toBeNull()
  rerender(result(mcp, false, false))
  expect(container).toBeEmptyDOMElement()
  rerender(result(mcp))
  expect(action()).toBeVisible()
  fireEvent.click(action()!)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Load image' }))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(request).toHaveBeenCalledExactlyOnceWith(url, expect.any(Object))
  expect(container).toHaveTextContent(text)
  expect(createObjectURL).not.toHaveBeenCalled()
  fireEvent.click(retry)
  expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:standalone-1')
  expect(request).toHaveBeenCalledTimes(2)
})

describe('ToolResultBlock · images returned by a tool (#1397)', () => {
  it('shows the picture of an image-only result, with no empty text preview under it', () => {
    const { container } = render(
      <ToolResultBlock content={[IMAGE_BLOCK]} isError={false} toolName="mcp__shots__take" />,
    )

    expect(screen.getByRole('group', { name: 'mcp__shots__take result' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:standalone-1')
    // The text preview is a monospace band; there is no text to put in it.
    expect(container.querySelector('.font-mono')).toBeNull()
    expect(container.innerHTML).not.toContain(MARKER)
  })

  it('keeps the text preview when the result has text as well', () => {
    const { container } = render(
      <ToolResultBlock content={[{ type: 'text', text: 'Captured example.com' }, IMAGE_BLOCK]} isError={false} />,
    )

    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
    expect(container.querySelector('.font-mono')).toHaveTextContent('Captured example.com')
    expect(screen.getByRole('group', { name: 'Tool result' })).toBeInTheDocument()
  })

  it('shows the picture of a failed result as well', () => {
    render(
      <ToolResultBlock content={[{ type: 'text', text: 'Partial capture' }, IMAGE_BLOCK]} isError />,
    )

    expect(screen.getByText('Partial capture')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })

  it('says when a returned image is not shown, and shows no text band for it', () => {
    const { container } = render(<ToolResultBlock content={[SVG_BLOCK]} isError={false} />)

    expect(screen.getByText('Images not shown: 1')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
    expect(container.querySelector('.font-mono')).toBeNull()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('renders a text-only result exactly as before', () => {
    const { container } = render(<ToolResultBlock content="plain output" isError={false} />)

    expect(container.querySelector('[data-tool-result-images]')).toBeNull()
    expect(container.querySelector('.font-mono')).toHaveTextContent('plain output')
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('renders nothing, and makes no picture, when it is not standalone', () => {
    const { container } = render(<ToolResultBlock content={[IMAGE_BLOCK]} isError={false} standalone={false} />)

    expect(container).toBeEmptyDOMElement()
    expect(createObjectURL).not.toHaveBeenCalled()
  })
})
