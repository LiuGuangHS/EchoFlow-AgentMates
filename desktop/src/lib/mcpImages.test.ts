import { afterEach, describe, expect, it, vi } from 'vitest'
import { getBaseUrl, setApiConnection } from '@/api/client'
import * as phoneWorkspace from './phoneWorkspace'
import { quadrantPng } from '@/test/fixtures/png'
import { extractMcpImages, fetchMcpImage } from './mcpImages'
import { TOOL_RESULT_IMAGE_MAX_BYTES, type ToolResultImage } from './toolResultContent'

const base = getBaseUrl()
const chart = 'https://images.example.test/chart.png?sig=abc%2Bdef'
const inline: ToolResultImage = { mediaType: 'image/png', data: 'AA==' }

afterEach(() => {
  setApiConnection(base, null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MCP image links', () => {
  it('does not offer the resource URI again when MCP embeds its picture', () => {
    const links = extractMcpImages([
      { type: 'text', text: '[Resource from shots at ' + chart + '] ' },
      { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } },
      { type: 'text', text: '[Resource link: Another chart] https://images.example.test/other.png' },
      { type: 'text', text: 'Structured content:\n' + JSON.stringify({ image: chart }) },
    ], [inline])
    expect(links.urls.map(url => url.href)).toEqual(['https://images.example.test/other.png'])
  })

  it('reads structured and plain results in order, retaining signed queries and avoiding duplicate links', () => {
    const result = extractMcpImages({ content: [
      { type: 'text', text: JSON.stringify({ data: { results: [
        { imageUrl: chart + '#section' }, { thumbnail_url: 'https://images.example.test/thumbnail?id=2' },
        { image_url: { url: 'https://images.example.test/photo' } },
        { type: 'image', source: { type: 'url', url: 'https://images.example.test/hidden.png' } },
        { url: 'https://images.example.test/product' }, { description: 'https://images.example.test/wrong.png' },
      ] } }) },
      { type: 'image', source: { type: 'url', url: 'https://images.example.test/rejected.png' } },
      { type: 'text', text: '![Chart](' + chart + ')，另见 https://images.example.test/plot.WeBp。' },
    ] }, [])
    expect(result.urls.map(url => url.href)).toEqual([
      chart, 'https://images.example.test/thumbnail?id=2', 'https://images.example.test/photo',
      'https://images.example.test/plot.WeBp',
    ])
    expect(result.maxBytes).toBe(TOOL_RESULT_IMAGE_MAX_BYTES)
  })

  it('bounds work on malformed, deeply nested and oversized results and counts existing images', () => {
    const items = Array.from({ length: 15 }, (_, i) => ({ image: chart + i }))
    const result = extractMcpImages(JSON.stringify({ items }), [inline, inline])
    expect(result.urls.map(url => url.href)).toEqual(items.slice(0, 4).map(item => item.image))
    expect(extractMcpImages({ image: chart }, Array(6).fill(inline)).urls).toEqual([])
    const fullImage: ToolResultImage = { mediaType: 'image/png', data: 'A'.repeat(Math.ceil(TOOL_RESULT_IMAGE_MAX_BYTES / 3) * 4 - 1) + '=' }
    expect(extractMcpImages(chart, [fullImage, fullImage, fullImage]).urls).toEqual([])
    expect(extractMcpImages('x'.repeat(256 * 1024) + ' ' + chart, []).urls).toEqual([])
    expect(extractMcpImages({ image: chart + 'x'.repeat(9000) }, []).urls).toEqual([])
    expect(extractMcpImages('{"image_url":"' + chart, []).urls).toEqual([])
    const deep = Array.from({ length: 30 }).reduce<object>(child => ({ child }), { image: chart })
    expect(extractMcpImages(deep, []).urls).toEqual([])
    const cyclic: Record<string, unknown> = { image: chart }
    cyclic.loop = cyclic
    expect(extractMcpImages(cyclic, []).urls).toHaveLength(1)
  })

  it('omits non-HTTPS, private literals, the current service, embedded user information and SVG', async () => {
    setApiConnection('https://app.example.test/path', 'fixture-only')
    const links = [
      'http://images.example.test/one.png', 'file:///tmp/p.png', 'data:image/png;base64,AA==',
      'https://user:pass@images.example.test/private.png', 'https://localhost/private.png',
      'https://printer.local/a.png', 'https://[::1]/a.png', 'https://192.168.1.42/a.png',
      'https://app.example.test.:444/one.png', 'https://images.example.test/b.%73vg', 'https://images.example.test/b.svg?size=2',
    ]
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    expect(extractMcpImages({ images: links }, []).urls).toEqual([])
    const [oldLink] = extractMcpImages(chart, []).urls
    setApiConnection('https://images.example.test', 'new-fixture')
    await expect(fetchMcpImage(oldLink!, TOOL_RESULT_IMAGE_MAX_BYTES, new AbortController().signal)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('refuses direct requests from phone workspaces and public access, even for an already parsed URL', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const load = () => fetchMcpImage(new URL(chart), 128, new AbortController().signal)
    const phone = vi.spyOn(phoneWorkspace, 'isPhoneWorkspaceMode').mockReturnValue(true)
    await expect(load()).rejects.toThrow()
    phone.mockRestore()
    const previous = location.href
    try {
      history.replaceState(null, '', '/remote/')
      await expect(load()).rejects.toThrow()
    } finally {
      history.replaceState(null, '', previous)
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('fetches one image without application credentials, cookies, redirects, caching or a referrer', async () => {
    setApiConnection('https://app.example.test', 'fixture-only')
    const bytes = quadrantPng()
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 3))
        controller.enqueue(bytes.slice(3))
        controller.close()
      },
    }), { headers: { 'content-type': 'Image/PNG; charset=binary' } }))
    vi.stubGlobal('fetch', request)
    const signal = new AbortController().signal
    const blob = await fetchMcpImage(new URL(chart), bytes.length, signal)
    expect(blob).toMatchObject({ type: 'image/png', size: bytes.length })
    expect(request).toHaveBeenCalledExactlyOnceWith(chart, expect.objectContaining({
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', signal,
    }))
    expect(new Headers(request.mock.calls[0]![1]?.headers).has('Authorization')).toBe(false)
  })

  it.each(['advertised size', 'stream size', 'vector', 'wrong bytes', 'empty', 'redirect'])('rejects %s', async reason => {
    const headers = new Headers({ 'content-type': reason === 'vector' ? 'image/svg+xml' : 'image/png' })
    if (reason === 'advertised size') headers.set('content-length', '129')
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        if (reason === 'stream size') {
          controller.enqueue(new Uint8Array(80))
          controller.enqueue(new Uint8Array(49))
        } else if (reason === 'wrong bytes' || reason === 'empty') {
          if (reason === 'wrong bytes') controller.enqueue(new TextEncoder().encode('<svg></svg>'))
          controller.close()
        }
      },
      cancel,
    })
    const response = new Response(body, { headers })
    if (reason === 'redirect') Object.defineProperty(response, 'redirected', { value: true })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    await expect(fetchMcpImage(new URL(chart), 128, new AbortController().signal)).rejects.toThrow()
    expect(body.locked).toBe(false)
    if (reason !== 'wrong bytes' && reason !== 'empty') expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels a delayed body read and releases the reader on abort', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({ cancel })
    const abort = new AbortController()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'image/png' } })))
    const pending = fetchMcpImage(new URL(chart), 2000, abort.signal)
    await vi.waitFor(() => expect(body.locked).toBe(true))
    abort.abort()
    await expect(pending).rejects.toThrow()
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })
})
