import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiGetBlob = vi.hoisted(() => vi.fn())

vi.mock('../api/client', () => ({
  apiGetBlob,
  getBaseUrl: () => 'http://127.0.0.1:3456',
}))

import { attachAuthedImageFallback, canFetchOriginalImage, fetchServerImageBlob, fetchServerImageBlobUrl } from './authedImage'
import * as phone from './phoneWorkspace'

beforeEach(() => {
  apiGetBlob.mockReset().mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:http://localhost/x')
    static revokeObjectURL = vi.fn()
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('phone workspace image bytes', () => {
  const session = '159eed03-87d3-444a-9c26-2c5672b0bb12'
  const root = '/api/sessions/' + session

  beforeEach(() => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  })

  it('loads session previews through the image bridge and requests the original only for export', async () => {
    const src = 'http://127.0.0.1:3456/preview-fs/' + session + '//tmp/50%25%20a%2Bb.png'
    const image = new Blob(['original'], { type: 'image/png' })
    const path = root + '/media-image?path=%2Ftmp%2F50%25+a%2Bb.png'
    await fetchServerImageBlobUrl(src)
    expect(apiGetBlob).toHaveBeenLastCalledWith(path)
    apiGetBlob.mockResolvedValueOnce(image)
    await expect(fetchServerImageBlob(src, { original: true })).resolves.toBe(image)
    expect(apiGetBlob).toHaveBeenLastCalledWith(path + '&variant=full')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['/preview-fs/' + session + '/out/plot.png', '/media-image?path=out%2Fplot.png&variant=full'],
    [root + '/media-image?path=out%2Fplot.png&variant=thumb', '/media-image?path=out%2Fplot.png&variant=full'],
    [root + '/tool-images/tool_1/0?variant=thumb', '/tool-images/tool_1/0?variant=full'],
  ])('requests full pixels for %s', async (src, expected) => {
    await fetchServerImageBlob(src, { original: true })
    expect(apiGetBlob).toHaveBeenCalledWith(root + expected)
  })

  it.each([
    'blob:http://127.0.0.1:3456/example',
    'https://example.com/preview-fs/' + session + '/out.png',
    '/api/filesystem/file?path=unscoped.png',
    '/preview-fs/not-a-session/out.png',
    '/preview-fs/' + session + '/other.png%23shot.png',
    root + '/media-image?path=other.png%3Fshot.png',
    '/preview-fs/' + session + '/out.svg',
    root + '/media-image?path=good.png&path=other.png',
    root + '/media-image?path=https%3A%2F%2Fimages.example.test%2Fimage.png',
    root + '/media-image?path=..%2Fimage.png',
    root + '/tool-images/tool_1/0?token=fixture',
    'http://user@127.0.0.1:3456' + root + '/tool-images/tool_1/0',
    '/preview-fs/' + session + '/%ZZ.png',
    '/preview-fs/not-a-session/%2e%2e/' + session + '/other.png',
    root + '/media-image?path=missing%ZZ.png',
  ])('keeps unsupported originals off the bridge (%s)', async (src) => {
    expect(canFetchOriginalImage(src)).toBe(false)
    await expect(fetchServerImageBlob(src, { original: true })).rejects.toThrow()
    expect(apiGetBlob).not.toHaveBeenCalled()
  })

  it.each([root + '/messages', '/api/filesystem/file?path=a.png', root + '/media-image?path=one.png&url=other.png'])(
    'rejects non-image transport requests even on a preview retry (%s)', async src => {
      await expect(fetchServerImageBlobUrl(src, true)).rejects.toThrow()
      expect(apiGetBlob).not.toHaveBeenCalled()
    },
  )
})

describe('fetchServerImageBlobUrl', () => {
  it('bypasses cached missing-file responses when the user explicitly retries', async () => {
    await fetchServerImageBlobUrl('http://127.0.0.1:3456/preview-fs/s1/late.png', true)
    expect(apiGetBlob).toHaveBeenCalledWith('/preview-fs/s1/late.png', { cache: 'no-store' })
  })
  it('fetches a local-server image through the credentialed client and returns an object URL', async () => {
    const src = `http://127.0.0.1:3456/api/filesystem/file?path=${encodeURIComponent('/tmp/fti work/chart.png')}`

    await expect(fetchServerImageBlobUrl(src)).resolves.toBe('blob:http://localhost/x')

    // Path and query only: the client prepends its own base URL and credential.
    expect(apiGetBlob).toHaveBeenCalledWith(`/api/filesystem/file?path=${encodeURIComponent('/tmp/fti work/chart.png')}`)
  })

  it('serves a session preview URL the same way', async () => {
    await fetchServerImageBlobUrl('http://127.0.0.1:3456/preview-fs/s1/out/frame.png')

    expect(apiGetBlob).toHaveBeenCalledWith('/preview-fs/s1/out/frame.png')
  })

  it.each([
    'https://example.com/cat.png',
    'http://127.0.0.1:9999/api/filesystem/file?path=%2Fetc%2Fhosts',
    'http://localhost:3456/api/filesystem/file?path=%2Ftmp%2Fa.png',
  ])('never sends the credential to another origin (%s)', async (src) => {
    await expect(fetchServerImageBlobUrl(src)).rejects.toThrow('Not a local-server image URL')

    expect(apiGetBlob).not.toHaveBeenCalled()
  })

  it('propagates a refusal so the caller can show the failure notice', async () => {
    apiGetBlob.mockRejectedValue(new Error('403'))

    await expect(fetchServerImageBlobUrl('http://127.0.0.1:3456/api/filesystem/file?path=%2Ftmp%2Fa.png')).rejects.toThrow('403')
  })
})

describe('attachAuthedImageFallback', () => {
  const localSrc = 'http://127.0.0.1:3456/api/filesystem/file?path=%2Ftmp%2Fa.png'

  function mount(src: string) {
    const container = document.createElement('div')
    container.innerHTML = `<p><img alt="a" src="${src}"></p>`
    document.body.appendChild(container)
    const detach = attachAuthedImageFallback(container)
    return { container, image: container.querySelector('img')!, detach }
  }

  it('swaps a refused local image for an authenticated copy', async () => {
    const { image, detach } = mount(localSrc)

    image.dispatchEvent(new Event('error'))

    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:http://localhost/x'))
    detach()
  })

  it('retries each image only once, so a broken body does not loop', async () => {
    const { image, detach } = mount(localSrc)
    image.dispatchEvent(new Event('error'))
    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:http://localhost/x'))

    image.dispatchEvent(new Event('error'))

    expect(apiGetBlob).toHaveBeenCalledTimes(1)
    detach()
  })

  it.each(['https://example.com/cat.png', 'data:image/png;base64,AAAA'])('leaves %s alone', async (src) => {
    const { image, detach } = mount(src)

    image.dispatchEvent(new Event('error'))
    await Promise.resolve()

    expect(apiGetBlob).not.toHaveBeenCalled()
    expect(image.getAttribute('src')).toBe(src)
    detach()
  })

  it('frees its object URLs and stops listening once detached', async () => {
    const { image, detach } = mount(localSrc)
    image.dispatchEvent(new Event('error'))
    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:http://localhost/x'))

    detach()

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/x')
    const other = document.createElement('img')
    other.setAttribute('src', localSrc)
    image.parentElement!.appendChild(other)
    other.dispatchEvent(new Event('error'))
    expect(apiGetBlob).toHaveBeenCalledTimes(1)
  })
})
