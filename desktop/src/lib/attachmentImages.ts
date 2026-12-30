import { getBaseUrl } from '../api/client'
import { filesystemImageUrl, isAbsoluteLocalPath } from './handlePreviewLink'
import { LEGACY_INTERNAL_DIRNAMES } from '../../../src/shared/brandCompatibility'
import { isInlineImagePath } from '../../../src/shared/attachmentReferences'

export { isInlineImagePath }

/** Host-managed ImageGen results already render through their dedicated result card. */
export function isManagedGeneratedImagePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/')
  return /(?:^|\/)echoflow-code\/generated-images\//.test(normalized) || normalized.includes(`/${LEGACY_INTERNAL_DIRNAMES[0]}/generated-images/`)
}

/** Serves a local absolute image path through the local server. */
export function localImageFileUrl(filePath: string): string {
  return filesystemImageUrl(getBaseUrl(), filePath)
}

type ImageSourceCandidate = {
  previewUrl?: string
  data?: string
  path?: string
  isDirectory?: boolean
}

/**
 * Resolves what an image attachment should render from.
 *
 * Desktop attachments are path-only by design (see `fix: keep desktop attachments
 * path-only`), so a pasted image usually carries neither `previewUrl` nor `data`
 * and has to be streamed back from the local server instead of being inlined into
 * the websocket payload.
 */
export function attachmentImageSource(attachment: ImageSourceCandidate): string | undefined {
  if (attachment.previewUrl) return attachment.previewUrl
  if (attachment.data) return attachment.data
  if (attachment.isDirectory) return undefined

  const filePath = attachment.path
  if (!filePath || !isAbsoluteLocalPath(filePath) || !isInlineImagePath(filePath)) {
    return undefined
  }

  return localImageFileUrl(filePath)
}
