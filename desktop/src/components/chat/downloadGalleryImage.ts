import { getBaseUrl } from '@/api/client'
import { connectionSignal } from '@/api/connectionLifetime'
import { canFetchOriginalImage, fetchServerImageBlob, fetchServerImageBlobUrl } from '@/lib/authedImage'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { PRODUCT_SLUG } from '@/lib/productIdentity.generated'
import { TOOL_RESULT_IMAGE_MEDIA_TYPES, toolResultImageToBlob, type ToolResultImage } from '@/lib/toolResultContent'
import type { GalleryImage } from '@/components/chat/conversationImageGallery'
import { PHONE_EXPORT_MAX_BYTES } from '../../../../src/shared/phoneWorkspace'

const IMAGE_EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
}

const MAX_ENCODED_LENGTH = 4 * Math.ceil(PHONE_EXPORT_MAX_BYTES / 3)

/** External MCP links have their own explicit confirmation flow outside the gallery. */
export function isGalleryImageSource(src: string): boolean {
  if (/^(?:data:image\/|blob:)/i.test(src)) return true
  if (!src || /[\r\n\t\\]/.test(src)) return false
  return /^\/(?!\/)/.test(src) || src.startsWith(getBaseUrl() + '/')
}

function phoneImageType(value: string) {
  const type = value.split(';', 1)[0]!.trim().toLowerCase()
  const normalized = type === 'image/jpg' ? 'image/jpeg' : type
  return TOOL_RESULT_IMAGE_MEDIA_TYPES.find(item => item === normalized)
}

function phoneImageSource(image: GalleryImage): ToolResultImage | string | undefined {
  // A tool row's object URL may have been revoked. The capture still owns its pixels.
  if (image.inline) {
    const { data, mediaType } = image.inline
    if (data && data.length <= MAX_ENCODED_LENGTH && phoneImageType(mediaType)) return image.inline
    return
  }
  if (/^blob:/i.test(image.src)) return
  if (!/^data:/i.test(image.src)) return canFetchOriginalImage(image.src) ? image.src : undefined
  const header = /^data:(image\/[\w.+-]+);base64,/i.exec(image.src)
  if (!header || image.src.length === header[0].length || image.src.length - header[0].length > MAX_ENCODED_LENGTH) return
  const mediaType = phoneImageType(header[1]!)
  if (mediaType) return { mediaType, data: image.src.slice(header[0].length) }
}

export function canDownloadGalleryImage(image: GalleryImage): boolean {
  const workspace = getPhoneWorkspace()
  if (workspace) return workspace.fileExport === true && Boolean(phoneImageSource(image))
  return !isPhoneWorkspaceMode() && (!!image.inline || isGalleryImageSource(image.src))
}

/** Download original pixels. Only a confirmed native save returns true. */
export async function downloadGalleryImage(image: GalleryImage): Promise<boolean> {
  const workspace = getPhoneWorkspace()
  if (workspace || isPhoneWorkspaceMode()) {
    if (workspace?.fileExport !== true) throw new Error('Image export unavailable')
    const source = phoneImageSource(image)
    if (!source) throw new Error('Image export unavailable')
    const owner = connectionSignal()
    const blob = typeof source === 'string'
      ? await fetchServerImageBlob(source, { original: true })
      : toolResultImageToBlob(source)
    if (owner.aborted || getPhoneWorkspace() !== workspace || !workspace.fileExport) return false
    const type = phoneImageType(blob.type)
    if (!type || !blob.size || blob.size > PHONE_EXPORT_MAX_BYTES) throw new Error('Invalid image export')
    return workspace.saveExport(`${PRODUCT_SLUG}-image-${Date.now()}.${IMAGE_EXTENSION_BY_MEDIA_TYPE[type]}`, blob)
  }

  if (!image.inline && !isGalleryImageSource(image.src)) throw new Error('Invalid gallery image')
  let ownedUrl: string | undefined
  try {
    const src = image.inline
      ? (ownedUrl = URL.createObjectURL(toolResultImageToBlob(image.inline)))
      : /^(?:data:image\/|blob:)/i.test(image.src)
        ? image.src
        : (ownedUrl = await fetchServerImageBlobUrl(image.src))
    const name = (image.path ? image.path.split(/[\\/]/).pop() : image.name.replace(/[\\/]/g, '-')) || 'image'
    const mediaType = image.inline?.mediaType ?? /^data:(image\/[^;,]+)/i.exec(image.src)?.[1]
    const extension = mediaType ? IMAGE_EXTENSION_BY_MEDIA_TYPE[mediaType.toLowerCase()] : undefined
    const existingExtension = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i.exec(name)
    let downloadName = name
    if (!existingExtension) {
      downloadName = `${name}.${extension ?? 'png'}`
    } else if (extension && existingExtension[1]!.toLowerCase().replace('jpeg', 'jpg') !== extension) {
      // A Read result may contain JPEG pixels compressed from a PNG source.
      downloadName = `${name.slice(0, -existingExtension[0].length)}.${extension}`
    }
    const link = document.createElement('a')
    link.href = src
    link.download = downloadName
    document.body.appendChild(link)
    link.click()
    link.remove()
    return false
  } finally {
    // Chromium needs the object URL to outlive the initiating click.
    const url = ownedUrl
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
