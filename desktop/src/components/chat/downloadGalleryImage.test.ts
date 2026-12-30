import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { canDownloadGalleryImage, downloadGalleryImage } from '@/components/chat/downloadGalleryImage'
import { fetchServerImageBlobUrl } from '@/lib/authedImage'
import * as phone from '@/lib/phoneWorkspace'
import { PHONE_EXPORT_MAX_BYTES } from '../../../../src/shared/phoneWorkspace'

const apiGetBlob = vi.hoisted(() => vi.fn())
vi.mock('@/api/client', () => ({ apiGetBlob, getBaseUrl: () => 'http://127.0.0.1:3456' }))
vi.mock('@/lib/authedImage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/authedImage')>(),
  fetchServerImageBlobUrl: vi.fn(),
}))

describe('downloadGalleryImage', () => {
  const downloads: Array<{ href: string; name: string }> = []
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    downloads.length = 0
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, name: this.download })
    })
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:download-original')
      static revokeObjectURL = vi.fn()
    })
    vi.mocked(fetchServerImageBlobUrl).mockResolvedValue('blob:download-server')
  })
  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('does not fall back to an anchor while the phone port is missing', async () => {
    vi.stubEnv('MODE', 'phone-workspace')
    const image = { src: 'data:image/png;base64,iVBORw0KGgoB', name: 'local.png' }
    await expect(downloadGalleryImage(image)).rejects.toThrow()
    expect(downloads).toHaveLength(0)
    expect(canDownloadGalleryImage(image)).toBe(false)
  })

  it('downloads the chosen inline pixels and releases only its own object URL', async () => {
    await downloadGalleryImage({ src: 'blob:row-thumbnail', name: 'Screenshot', inline: { mediaType: 'image/png', data: 'AAAA' } })
    expect(downloads).toEqual([{ href: 'blob:download-original', name: 'Screenshot.png' }])
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    vi.runOnlyPendingTimers()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:download-original')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:row-thumbnail')
  })

  it('uses the authenticated image fetch for server files and their original filename', async () => {
    const src = 'http://127.0.0.1:3456/api/filesystem/image?path=chart.webp'
    await downloadGalleryImage({ src, name: 'Chart', path: 'C:\\Pictures\\chart.webp' })
    expect(fetchServerImageBlobUrl).toHaveBeenCalledWith(src)
    expect(downloads).toEqual([{ href: 'blob:download-server', name: 'chart.webp' }])
    vi.runOnlyPendingTimers()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:download-server')
  })

  it.each([
    [{ src: 'blob:row-thumbnail', name: 'Screenshot', path: '/tmp/screen.png', inline: { mediaType: 'image/jpeg' as const, data: 'AAAA' } }, 'screen.jpg'],
    [{ src: 'data:image/webp;base64,AAAA', name: 'photo.png' }, 'photo.webp'],
  ])('uses the actual pixel format when it differs from the original filename', async (image, name) => {
    // Read can return compressed JPEG pixels for an original PNG path.
    await downloadGalleryImage(image)
    expect(downloads[0]?.name).toBe(name)
  })

  it.each(['图片 1/1', '图片 1\\1'])('preserves display names containing filename separators: %s', async (name) => {
    await downloadGalleryImage({ src: 'data:image/png;base64,AAAA', name })
    expect(downloads[0]?.name).toBe('图片 1-1.png')
  })

  it('preserves an existing matching JPEG extension', async () => {
    await downloadGalleryImage({ src: 'data:image/jpeg;base64,AAAA', name: 'Photo.JPEG' })
    expect(downloads[0]?.name).toBe('Photo.JPEG')
  })

  it('keeps existing inline URLs alive and propagates failed downloads without a broken link', async () => {
    await downloadGalleryImage({ src: 'data:image/jpeg;base64,AAAA', name: 'Photo' })
    expect(downloads).toEqual([{ href: 'data:image/jpeg;base64,AAAA', name: 'Photo.jpg' }])
    vi.mocked(fetchServerImageBlobUrl).mockRejectedValueOnce(new Error('Image unavailable'))
    await expect(downloadGalleryImage({ src: 'http://127.0.0.1:3456/missing.png', name: 'missing.png' })).rejects.toThrow('Image unavailable')
    expect(downloads).toHaveLength(1)
    vi.runOnlyPendingTimers()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  describe('phone workspace', () => {
    const original = '/api/sessions/159eed03-87d3-444a-9c26-2c5672b0bb12/tool-images/tool_1/0'
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const save = vi.fn<typeof workspace.saveExport>()

    beforeEach(() => {
      vi.setSystemTime(1_800_000_000_000)
      apiGetBlob.mockReset()
      workspace.fileExport = true
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      vi.spyOn(workspace, 'saveExport').mockImplementation(save.mockReset().mockResolvedValue(true))
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('CSP')))
    })

    afterEach(() => {
      expect(downloads).toHaveLength(0)
      expect(fetch).not.toHaveBeenCalled()
      expect(URL.createObjectURL).not.toHaveBeenCalled()
      expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    })

    it.each([
      ['png', 'png'], ['jpeg', 'jpg'], ['jpg', 'jpg'], ['webp', 'webp'], ['gif', 'gif'],
    ])('sends the unmodified %s bytes with a protocol filename, independent of the source name', async (type, ext) => {
      const data = btoa('original\0\xff')
      const src = 'data:image/' + type + ';base64,' + data
      await expect(downloadGalleryImage({ src, name: 'wrong.svg', path: '/private/wrong.svg' })).resolves.toBe(true)
      expect(save).toHaveBeenCalledWith('agentmates-image-1800000000000.' + ext, expect.any(Blob))
      await expect(phone.encodePhoneBlob(save.mock.calls[0]![1])).resolves.toBe(data)
    })

    it('saves the captured tool pixels even with a blob preview and an unrelated filename', async () => {
      const inline = { mediaType: 'image/jpeg' as const, data: btoa('captured') }
      await downloadGalleryImage({ src: 'blob:thumbnail', name: 'read.png', path: '/tmp/read.png', inline })
      expect(save).toHaveBeenCalledWith('agentmates-image-1800000000000.jpg', expect.any(Blob))
      await expect(phone.encodePhoneBlob(save.mock.calls[0]![1])).resolves.toBe(inline.data)
      expect(apiGetBlob).not.toHaveBeenCalled()
    })

    it('sends the full authenticated image up to the exact shared byte limit and propagates cancellation', async () => {
      const blob = new Blob([new Uint8Array(PHONE_EXPORT_MAX_BYTES)], { type: 'image/gif' })
      apiGetBlob.mockResolvedValueOnce(blob)
      save.mockResolvedValueOnce(false)
      await expect(downloadGalleryImage({ src: original + '?variant=thumb', name: 'thumb.webp' })).resolves.toBe(false)
      expect(apiGetBlob).toHaveBeenCalledWith(original + '?variant=full')
      expect(save.mock.calls[0]?.[0]).toBe('agentmates-image-1800000000000.gif')
      expect(save.mock.calls[0]?.[1]).toBe(blob)
    })

    it('rejects oversized base64 before decoding it', async () => {
      const decode = vi.spyOn(globalThis, 'atob').mockReturnValue('decoded')
      const src = 'data:image/png;base64,' + 'AAAA'.repeat(Math.ceil(PHONE_EXPORT_MAX_BYTES / 3) + 1)
      await expect(downloadGalleryImage({ src, name: 'large.png' })).rejects.toThrow()
      expect(decode).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
    })

    it.each([
      'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/avif;base64,AAAA', 'data:image/png;base64,',
      'data:image/png;base64,%%%', 'blob:http://127.0.0.1:3456/thumbnail',
    ])('refuses %s without reading a replacement file', async (src) => {
      await expect(downloadGalleryImage({ src, name: 'pic.png', path: '/tmp/pic.png' })).rejects.toThrow()
      expect(apiGetBlob).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
    })

    it.each([
      ['image/svg+xml', 12], ['image/avif', 12], ['image/png', 0], ['image/jpeg', PHONE_EXPORT_MAX_BYTES + 1],
    ] as const)('keeps a %s response of %i bytes out of the picker', async (type, size) => {
      apiGetBlob.mockResolvedValueOnce(new Blob([new Uint8Array(size)], { type }))
      await expect(downloadGalleryImage({ src: original, name: 'pic.png' })).rejects.toThrow()
      expect(save).not.toHaveBeenCalled()
    })

    it('does not read or export an image without file export capability', async () => {
      workspace.fileExport = false
      await expect(downloadGalleryImage({ src: original, name: 'pic.png' })).rejects.toThrow()
      expect(apiGetBlob).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
    })

    it('propagates refusal of the original without substituting the thumbnail or opening a link', async () => {
      apiGetBlob.mockRejectedValueOnce(new Error('403'))
      const image = { src: original + '?variant=thumb', name: 'thumb.png', path: '/tmp/other.png' }
      await expect(downloadGalleryImage(image)).rejects.toThrow('403')
      expect(apiGetBlob).toHaveBeenCalledExactlyOnceWith(original + '?variant=full')
      expect(save).not.toHaveBeenCalled()
    })

    it.each(['workspace', 'connection'])('discards a late original after the %s changes', async change => {
      apiGetBlob.mockResolvedValueOnce(new Blob(['pixels'], { type: 'image/png' }))
      const pending = downloadGalleryImage({ src: original, name: 'pic.png' })
      if (change === 'workspace') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(null)
      else endConnection()
      await expect(pending).resolves.toBe(false)
      expect(save).not.toHaveBeenCalled()
    })
  })
})
