import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { endConnection } from '@/api/connectionLifetime'
import { createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import type { UIMessage } from '@/types/chat'
import type { GalleryImage } from '@/components/chat/conversationImageGallery'
import * as clipboard from '@/lib/clipboard'
import { TOOL_RESULT_IMAGE_MAX_BYTES } from '@/lib/toolResultContent'
import { quadrantPng } from '@/test/fixtures/png'
import { ToolCallBlock } from './ToolCallBlock'
import { ToolCallGroup } from './ToolCallGroup'
import { ToolResultBlock } from './ToolResultBlock'

type GalleryImages = GalleryImage[]

// The real lightbox renders; it is wrapped only to record what it was handed.
const lightbox = vi.hoisted(() => ({ images: [] as GalleryImages }))

vi.mock('./ImageGalleryModal', async () => {
  const actual = await vi.importActual<typeof import('./ImageGalleryModal')>('./ImageGalleryModal')
  const { createElement } = await import('react')
  return {
    ImageGalleryModal: (props: ComponentProps<typeof actual.ImageGalleryModal>) => {
      lightbox.images = props.images as GalleryImages
      return createElement(actual.ImageGalleryModal, props)
    },
  }
})

/** Unmistakable in the DOM if it ever leaks: the base64 of a sentence. */
const MARKER = Buffer.from('UNIQUE_IMAGE_PAYLOAD_MARKER').toString('base64')
const IMAGE_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: MARKER } }
const SVG_BLOCK = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/svg+xml', data: Buffer.from('<svg onload="alert(1)"/>').toString('base64') },
}

let counter = 0
let createObjectURL: ReturnType<typeof vi.fn>
let revokeObjectURL: ReturnType<typeof vi.fn>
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
  lightbox.images = []
  useSettingsStore.setState({ locale: 'en' })
  useTabStore.setState({ activeTabId: 'active-tab', tabs: [{ sessionId: 'active-tab', title: 'Test', type: 'session' as const, status: 'idle' }] })
  useChatStore.setState({ sessions: {} })
  createObjectURL = vi.fn(() => `blob:tool-image-${(counter += 1)}`)
  revokeObjectURL = vi.fn()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL })
})

afterEach(() => {
  cleanup()
  restoreUrlMember('createObjectURL', savedUrlMembers.create)
  restoreUrlMember('revokeObjectURL', savedUrlMembers.revoke)
})

function disclosureOf(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-chat-disclosure="true"]')!
}

describe('MCP image links', () => {
  const signed = 'https://images.example.test/render?id=7&sig=fixture%2Bvalue'
  const request = vi.fn<typeof fetch>()
  const png = () => new Response(new Uint8Array(quadrantPng()), { headers: { 'Content-Type': 'image/png' } })

  beforeEach(() => {
    vi.stubGlobal('fetch', request.mockReset().mockRejectedValue(new Error('Unexpected request')))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('renders one action per link in cold history and previews only the confirmed image', async () => {
    const { MessageList } = await import('./MessageList')
    const chart = 'https://charts.example.test/plot.webp'
    const structured = JSON.stringify({ images: [chart + '#figure', signed] })
    const content = [
      { type: 'text', text: '[Resource link: Chart] ' + chart + ' (Overview)' },
      IMAGE_BLOCK,
      { type: 'text', text: 'Structured content:\n' + structured },
    ]
    const messages = mapHistoryMessagesToUiMessages([
      { id: 'call', type: 'assistant', timestamp: '2026-12-01T00:00:00Z',
        content: [{ type: 'tool_use', id: 'shot', name: 'mcp__shots__take', input: {} }] },
      { id: 'result', type: 'user', timestamp: '2026-12-01T00:00:01Z',
        content: [{ type: 'tool_result', tool_use_id: 'shot', content }] },
    ])
    useChatStore.setState({ sessions: { cold: { ...createDefaultSessionState(), messages, historyStatus: 'ready' } } })
    const { container } = render(<MessageList sessionId="cold" />)
    expect(screen.getByRole('button', { name: 'View external image 1 of 2 from charts.example.test' })).toBeVisible()
    fireEvent.click(disclosureOf(container))
    expect(container.textContent).toContain(structured)
    expect(container.innerHTML).not.toContain(MARKER)
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:tool-image-1')
    const view = screen.getByRole('button', { name: 'View external image 2 of 2 from images.example.test' })
    fireEvent.click(view)
    const confirmation = screen.getByRole('dialog', { name: 'Load external image?' })
    expect(confirmation).toHaveTextContent('images.example.test')
    expect(confirmation).toHaveTextContent('IP address')
    expect(confirmation).not.toHaveTextContent('sig=')
    expect(document.querySelector('img[src^="https:"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(view)
    expect(request).not.toHaveBeenCalled()
    request.mockResolvedValueOnce(png())
    fireEvent.click(screen.getByRole('button', { name: 'Load image' }))
    expect(await screen.findByRole('img', { name: 'images.example.test' })).toHaveAttribute('src', 'blob:tool-image-2')
    expect(request).toHaveBeenCalledExactlyOnceWith(signed, expect.any(Object))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:tool-image-2')
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:tool-image-1')
  })

  it.each(['close', 'replacement', 'connection change', 'unmount', 'timeout'])('discards a late image after %s', async change => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finish!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const row = () => (
      <ToolCallBlock toolName="mcp__shots__take" toolUseId="shot" input={{}}
        result={{ content: { image_url: signed }, isError: false }} />
    )
    const { rerender, unmount } = render(row())
    fireEvent.click(screen.getByRole('button', { name: 'View external image 1 of 1 from images.example.test' }))
    fireEvent.click(screen.getByRole('button', { name: 'Load image' }))
    const signal = request.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    if (change === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    if (change === 'replacement') rerender(row())
    if (change === 'connection change') act(() => endConnection())
    if (change === 'unmount') unmount()
    if (change === 'timeout') {
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    } else {
      expect(screen.queryByRole('dialog')).toBeNull()
    }
    expect(signal?.aborted).toBe(true)
    await act(async () => { finish(png()) })
    expect(request).toHaveBeenCalledOnce()
    expect(createObjectURL).not.toHaveBeenCalled()
  })
})

describe('ToolCallBlock · images returned by a tool (#1397)', () => {
  it.each(['Bash', 'PowerShell'])('keeps one terminal output beside an inline image from %s', toolName => {
    const content = { status: 'completed', content: [
      { type: 'text', text: 'pending\r\x1b[32mdone\x1b[0m' }, IMAGE_BLOCK, 'https://images.example.test/output.png',
    ] }
    const { container } = render(
      <ToolCallBlock toolName={toolName} input={{ command: 'plot' }} result={{ content, isError: false }} defaultExpanded />,
    )
    expect(container.querySelector('[data-shell-output]')?.textContent).toBe('done\nhttps://images.example.test/output.png')
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /View external image/ })).toBeNull()
    expect(container.innerHTML).not.toContain(MARKER)
    expect(screen.queryByText('Tool Output')).toBeNull()
  })

  it('shows an image-only shell result as a thumbnail, never as "No output"', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="Bash"
        input={{ command: 'python plot.py', description: 'Plot' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('No output')

    fireEvent.click(disclosureOf(container))

    expect(container.textContent).toContain('python plot.py')
    expect(container.textContent).not.toContain('No output')
    // Still exactly one picture: expanding must not add a second copy.
    expect(screen.getAllByRole('img')).toHaveLength(1)
  })

  it('never prints the base64, collapsed or expanded', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="Bash"
        input={{ command: 'python plot.py', description: 'Plot' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )
    expect(container.innerHTML).not.toContain(MARKER)

    fireEvent.click(disclosureOf(container))

    expect(container.innerHTML).not.toContain(MARKER)
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:tool-image-1')
  })

  it('shows the thumbnail while the row is still collapsed', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="Bash"
        input={{ command: 'python plot.py', description: 'Plot' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    expect(disclosureOf(container)).toHaveAttribute('aria-expanded', 'false')
    expect(container.querySelector('[data-tool-call-details]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })

  it('keeps the strip outside the disclosure, after the header, in the card chrome', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{ url: 'https://example.com' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    const card = container.querySelector('[data-tool-call-chrome="card"]')!
    const strip = card.querySelector('[data-tool-result-images]')!
    const header = disclosureOf(container)
    expect(strip).toBeTruthy()
    expect(header.contains(strip)).toBe(false)
    expect(header.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders it in the row chrome too, hanging off the row it belongs to', () => {
    const { container } = render(
      <ToolCallBlock
        chrome="row"
        toolName="mcp__shots__take"
        input={{ url: 'https://example.com' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    const row = container.querySelector('[data-tool-call-chrome="row"]')!
    const strip = row.querySelector('[data-tool-result-images]')!
    expect(strip).toBeTruthy()
    expect(disclosureOf(container).contains(strip)).toBe(false)
    // The row has no card padding; the strip hangs under the text column, past
    // the 22px node and its gap, where the expanded details also start.
    expect(strip.className).toMatch(/\bpl-\[30px\]/)
    expect(strip.className).not.toMatch(/\bpx-4\b/)
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })

  it('shows both the text and the picture of a mixed result', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{ url: 'https://example.com' }}
        result={{
          content: [{ type: 'text', text: 'Captured example.com' }, IMAGE_BLOCK],
          isError: false,
        }}
      />,
    )

    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
    // One line of output shows in the collapsed header.
    expect(container.textContent).toContain('Captured example.com')

    fireEvent.click(disclosureOf(container))

    expect(container.textContent).toContain('Tool Output')
    expect(container.textContent).toContain('Captured example.com')
    expect(container.innerHTML).not.toContain(MARKER)
    expect(screen.getAllByRole('img')).toHaveLength(1)
  })

  it('parses wrapped grep hits without feeding the image data to search', () => {
    const content = { status: 'completed', content: [{ type: 'text', text: 'src/a.ts:3:const hit = 1' }, IMAGE_BLOCK] }
    const { container } = render(
      <ToolCallBlock toolName="Grep" input={{ pattern: 'hit' }} result={{ content, isError: false }} />,
    )
    expect(disclosureOf(container)).toHaveTextContent('1 file · 1 match')
    fireEvent.click(disclosureOf(container))
    expect(container.querySelector('[data-search-result] mark')).toHaveTextContent('hit')
    expect(screen.getByRole('img')).toBeVisible()
    expect(container.innerHTML).not.toContain(MARKER)
  })

  it('still shows a picture that arrives with an error', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{ url: 'https://example.com' }}
        result={{ content: [{ type: 'text', text: 'Timed out after 30s' }, IMAGE_BLOCK], isError: true }}
      />,
    )

    expect(container.textContent).toContain('Timed out after 30s')
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })

  it('renders no thumbnail for an image the allowlist refuses, and does not crash', () => {
    const { container } = render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{ url: 'https://example.com' }}
        result={{ content: [SVG_BLOCK], isError: false }}
      />,
    )

    expect(screen.queryByRole('button', { name: /Open image/ })).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(createObjectURL).not.toHaveBeenCalled()
    // It does say something was left out, instead of silently showing nothing.
    expect(screen.getByText('Images not shown: 1')).toBeInTheDocument()
    expect(container.innerHTML).not.toContain('onload')
  })

  it('shows the pictures it can and counts the ones it cannot', () => {
    render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{}}
        result={{ content: [IMAGE_BLOCK, SVG_BLOCK], isError: false }}
      />,
    )

    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
    expect(screen.getByText('Images not shown: 1')).toBeInTheDocument()
  })

  it('keeps a rejected oversized picture out of the shell transcript', () => {
    const data = 'A'.repeat(4 * Math.ceil((TOOL_RESULT_IMAGE_MAX_BYTES + 1) / 3))
    const content = { content: [{ type: 'image', source: { ...IMAGE_BLOCK.source, data } }] }
    const { container } = render(
      <ToolCallBlock toolName="Bash" input={{ command: 'plot' }} result={{ content, isError: false }} />,
    )
    fireEvent.click(disclosureOf(container))
    expect(screen.getByText('Images not shown: 1')).toBeVisible()
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('No output')
    expect(container.textContent).not.toContain('AAAAAA')
  })

  it('shows nothing for a call that has not returned', () => {
    const { container } = render(
      <ToolCallBlock toolName="Read" input={{ file_path: '/tmp/pic.png' }} isPending />,
    )

    expect(container.querySelector('[data-tool-result-images]')).toBeNull()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it.each([
    ['a plain string', 'const answer = 42'],
    ['text blocks', [{ type: 'text', text: 'line one\nline two' }]],
  ])('leaves %s alone', (_label, content) => {
    const { container } = render(
      <ToolCallBlock toolName="Grep" input={{ pattern: 'answer' }} result={{ content, isError: false }} />,
    )

    expect(container.querySelector('[data-tool-result-images]')).toBeNull()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('does not decode again when the parent rebuilds the result object around the same content', () => {
    // ToolCallGroup builds a fresh { content, isError } on every render.
    const content = [IMAGE_BLOCK]
    const { rerender } = render(
      <ToolCallBlock toolName="mcp__shots__take" input={{}} result={{ content, isError: false }} />,
    )

    rerender(<ToolCallBlock toolName="mcp__shots__take" input={{}} result={{ content, isError: false }} />)

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('releases the picture when the row goes away', () => {
    const { unmount } = render(
      <ToolCallBlock toolName="mcp__shots__take" input={{}} result={{ content: [IMAGE_BLOCK], isError: false }} />,
    )

    unmount()

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:tool-image-1')
  })
})

describe.each(['call', 'standalone'])('tool result text in the %s view', view => {
  function result(content: unknown, isError = false) {
    return view === 'call'
      ? <ToolCallBlock toolName="mcp__shots__take" input={{}} result={{ content, isError }} />
      : <ToolResultBlock content={content} isError={isError} />
  }

  beforeEach(() => {
    vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function copy() {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    const calls = vi.mocked(clipboard.copyTextToClipboard).mock.calls
    expect(calls).toHaveLength(1)
    return calls[0]![0]
  }

  const text = '  中文😀\r\n\tline 2  '
  const blocks = [{ type: 'text', text }, IMAGE_BLOCK, 'tail', { text: 'end' }]
  it.each([
    ['bare blocks', blocks],
    ['content wrapper', { content: blocks }],
    ['completed wrapper', { status: 'completed', content: blocks }],
  ] as const)('shows and copies the same text and image for %s', async (_, content) => {
    const { container } = render(result(content))
    expect(container.innerHTML).not.toContain(MARKER)
    fireEvent.click(disclosureOf(container))
    expect(container.innerHTML).not.toContain(MARKER)
    expect(screen.getAllByRole('img')).toHaveLength(1)
    const copied = await copy()
    expect(Buffer.byteLength(copied)).toBe(Buffer.byteLength(text + '\ntail\nend'))
    expect(copied).toBe(text + '\ntail\nend')
  })

  it('keeps the omission notice and only the text when images are dropped', async () => {
    const content = { content: ['ok', SVG_BLOCK, ...Array(7).fill(IMAGE_BLOCK)] }
    const { container } = render(result(content))
    fireEvent.click(disclosureOf(container))
    expect(screen.getAllByRole('img')).toHaveLength(6)
    expect(screen.getByText('Images not shown: 2')).toBeVisible()
    expect(await copy()).toBe('ok')
    expect(container.innerHTML).not.toContain(MARKER)
  })

  it('keeps image-only wrappers out of text and releases the previous picture', () => {
    const { container, rerender } = render(result({ content: [IMAGE_BLOCK] }))
    expect(screen.getByRole('img')).toBeVisible()
    rerender(result({ status: 'completed', content: [SVG_BLOCK] }))
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:tool-image-1')
    expect(screen.getByText('Images not shown: 1')).toBeVisible()
    fireEvent.click(disclosureOf(container))
    expect(container.innerHTML).not.toContain(SVG_BLOCK.source.data)
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })

  it('retains a failed capture and its error without copying the image source', async () => {
    const { container } = render(result({ content: [{ type: 'text', text: 'Capture aborted' }, IMAGE_BLOCK] }, true))
    fireEvent.click(disclosureOf(container))
    expect(screen.getByRole('img')).toBeVisible()
    expect(container.textContent).toContain('Capture aborted')
    expect(container.innerHTML).not.toContain(MARKER)
    if (view === 'call') expect(await copy()).toBe('Capture aborted')
  })

  it.each([
    ['an ordinary object', { message: 'ok', count: 2 }],
    ['business fields beside content', { content: [{ type: 'text', text: 'keep' }], id: 17 }],
    ['an ordinary image record', { type: 'image', name: 'example', data: 'user value' }],
    ['an array of image records', [{ type: 'image', name: 'catalog', data: 'user value' }]],
    ['text and business fields', [{ text: 'keep', score: 5 }]],
    ['an ordinary content object', { content: 'literal', data: MARKER }],
    ['structured array', [1, false, null, { name: 'row', data: 'QUJD' }]],
    ['an unrecognized wrapper', { status: 'completed', content: [{ task: 'ok' }] }],
    ['literal JSON text', '  {"type":"image","source":{"data":"QUJD"}}\r\n'],
    ['unfinished JSON text', '{"content": ['],
  ] as const)('preserves %s byte for byte', async (_, content) => {
    const { container } = render(result(content))
    fireEvent.click(disclosureOf(container))
    expect(await copy()).toBe(typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  })

  it('keeps structured error details around a nested image without its bytes', async () => {
    const content = { error: 'retry later', code: 429, output: { content: [IMAGE_BLOCK, { type: 'text', text: 'partial' }] } }
    const { container } = render(result(content))
    fireEvent.click(disclosureOf(container))
    const copied = await copy()
    expect(copied).not.toContain(MARKER)
    expect(JSON.parse(copied)).toMatchObject({
      error: 'retry later', code: 429, output: { content: [{ type: 'image' }, { type: 'text', text: 'partial' }] },
    })
    expect(container.innerHTML).not.toContain(MARKER)
  })

  it('retains the diagnostic if a malformed response cannot be serialized', () => {
    const content = { error: 'Capture aborted', content: [IMAGE_BLOCK], cause: {} }
    content.cause = content
    const { container } = render(result(content, true))
    fireEvent.click(disclosureOf(container))
    expect(container.textContent).toContain('Capture aborted')
    expect(container.innerHTML).not.toContain(MARKER)
  })

  it('keeps unknown rows alongside text, an image and an MCP image in a nested result', async () => {
    const content = ['partial', IMAGE_BLOCK, { id: 8, content: [{ type: 'image', mimeType: 'image/png', data: MARKER }] }]
    const { container } = render(result(content))
    fireEvent.click(disclosureOf(container))
    const copied = await copy()
    expect(copied).not.toContain(MARKER)
    expect(JSON.parse(copied)).toMatchObject(['partial', { type: 'image' }, { id: 8, content: [{ type: 'image' }] }])
    expect(screen.getAllByRole('img')).toHaveLength(1)
  })
})

describe('ToolCallBlock · opening a returned image', () => {
  it('opens the lightbox on the clicked picture', () => {
    render(
      <ToolCallBlock toolName="mcp__shots__take" input={{}} result={{ content: [IMAGE_BLOCK, IMAGE_BLOCK], isError: false }} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open image 2 of 2' }))

    const dialog = screen.getByRole('dialog', { name: 'Image 2 of 2' })
    expect(dialog).toBeInTheDocument()
    expect(dialog.querySelector('img')).toHaveAttribute('src', 'blob:tool-image-2')
    expect(lightbox.images.map((image) => image.src)).toEqual(['blob:tool-image-1', 'blob:tool-image-2'])
  })

  it('offers the original file for a Read of an absolute path', () => {
    render(
      <ToolCallBlock
        toolName="Read"
        input={{ file_path: '/Users/me/project/shots/pic.png' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open image 1 of 1' }))

    expect(lightbox.images).toEqual([
      {
        src: 'blob:tool-image-1', name: 'pic.png', path: '/Users/me/project/shots/pic.png',
        inline: { mediaType: 'image/png', data: MARKER },
      },
    ])
    expect(screen.getByRole('dialog', { name: 'pic.png' })).toBeInTheDocument()
  })

  it('offers no original for a Read of a relative path', () => {
    render(
      <ToolCallBlock
        toolName="Read"
        input={{ file_path: 'shots/pic.png' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open image 1 of 1' }))

    expect(lightbox.images[0]).not.toHaveProperty('path')
  })

  it('offers no original when a tool other than Read merely has a file_path input', () => {
    // A screenshot tool's file_path is where it may have saved to, not a source
    // the returned pixels are a copy of.
    render(
      <ToolCallBlock
        toolName="mcp__shots__take"
        input={{ file_path: '/Users/me/project/shots/pic.png' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open image 1 of 1' }))

    expect(lightbox.images[0]).not.toHaveProperty('path')
  })

  it('offers no original for pictures no file produced', () => {
    render(
      <ToolCallBlock
        toolName="Bash"
        input={{ command: 'python plot.py' }}
        result={{ content: [IMAGE_BLOCK], isError: false }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open image 1 of 1' }))

    expect(lightbox.images[0]).not.toHaveProperty('path')
  })
})

describe('ToolCallGroup · images returned by a tool', () => {
  const readCall: Extract<UIMessage, { type: 'tool_use' }> = {
    id: 'read-use',
    type: 'tool_use',
    toolName: 'Read',
    toolUseId: 'read-1',
    input: { file_path: '/Users/me/pic.png' },
    timestamp: 1,
  }
  const grepCall: Extract<UIMessage, { type: 'tool_use' }> = {
    id: 'grep-use',
    type: 'tool_use',
    toolName: 'Grep',
    toolUseId: 'grep-1',
    input: { pattern: 'x' },
    timestamp: 2,
  }
  const resultMap = new Map<string, Extract<UIMessage, { type: 'tool_result' }>>([
    ['read-1', { id: 'read-result', type: 'tool_result', toolUseId: 'read-1', content: [IMAGE_BLOCK], isError: false, timestamp: 3 }],
    ['grep-1', { id: 'grep-result', type: 'tool_result', toolUseId: 'grep-1', content: 'none', isError: false, timestamp: 4 }],
  ])

  function renderGroup(toolCalls: Array<Extract<UIMessage, { type: 'tool_use' }>>) {
    return render(
      <ToolCallGroup
        toolCalls={toolCalls}
        resultMap={resultMap}
        childToolCallsByParent={new Map()}
        agentTaskNotifications={{}}
      />,
    )
  }

  it('shows the picture of a lone tool call', () => {
    renderGroup([readCall])

    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })

  it('shows the picture once a run of several calls is opened', () => {
    renderGroup([readCall, grepCall])

    fireEvent.click(screen.getByTestId('activity-group').querySelector('[data-chat-disclosure="true"]')!)

    expect(screen.getByRole('button', { name: 'Open image 1 of 1' })).toBeInTheDocument()
  })
})
