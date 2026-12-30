import { apiGetBlob, getBaseUrl } from '../api/client'
import { isPhoneWorkspaceRoute } from '../../../src/shared/phoneWorkspace'
import { isInlineImagePath } from '../../../src/shared/attachmentReferences'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from './phoneWorkspace'

function isSessionImagePath(path: string, original: boolean) {
  // The media endpoint trims paths and strips query/fragment suffixes.
  if (!path || path.length > 4096 || path.trim() !== path || /[?#\x00-\x1f\x7f]/.test(path)) return false
  if (/^[\\/]{2}/.test(path) || path.split(/[\\/]/).includes('..')) return false
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return false
  return isInlineImagePath(path) || (!original && /\.(?:avif|bmp)$/i.test(path))
}

function serverImagePath(src: string, original = false): string | undefined {
  const base = new URL(getBaseUrl())
  const target = new URL(src, base)
  if (!/^https?:$/.test(target.protocol) || target.origin !== base.origin || target.username || target.password) return

  if (!original && !getPhoneWorkspace() && !isPhoneWorkspaceMode()) return target.pathname + target.search

  // The native image transport accepts only two session routes. Check previews
  // as well as downloads before sending anything through the port.
  if (!/^(?:\/(?!\/)|https?:\/\/)/i.test(src) || /[\\#\x00-\x1f\x7f]/.test(src)) return
  // URL resolves dot segments before exposing the session id in pathname.
  if (/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(src.split('?', 1)[0]!) || /%(?![\da-f]{2})/i.test(src)) return
  const params = target.searchParams
  const variants = params.getAll('variant')
  if (variants.length > 1 || variants.some(value => value !== 'thumb' && value !== 'full')) return
  params.delete('variant')
  const preview = /^\/preview-fs\/([^/]+)\/(.+)$/.exec(target.pathname)
  if (preview) {
    if (target.search) return
    target.pathname = `/api/sessions/${preview[1]}/media-image`
    params.set('path', decodeURIComponent(preview[2]!))
  }
  if (!isPhoneWorkspaceRoute('GET', target.pathname)) return
  if (target.pathname.endsWith('/media-image')) {
    const path = params.get('path')
    if (path === null || [...params].length !== 1 || !isSessionImagePath(path, original)) return
  } else if (!target.pathname.includes('/tool-images/') || target.search) {
    return
  }
  if (original) params.set('variant', 'full')
  else if (variants[0]) params.set('variant', variants[0])
  return target.pathname + target.search
}

export function canFetchOriginalImage(src: string): boolean {
  try {
    return Boolean(serverImagePath(src, true))
  } catch {
    return false
  }
}

/**
 * Fetch a local-server image with the app's credential. Keep the original bytes
 * available to exporters without fetching a `blob:` URL under the renderer CSP.
 *
 * A bare `<img src>` cannot send `Authorization`, and the server refuses a
 * credential-less cross-site subresource load (it cannot tell the page from a
 * hostile one). The packaged desktop shell works around that by injecting the
 * header for an allowlist of media routes; a plain browser tab — the web UI, a LAN
 * or remote H5 client — has no such hook, so its images go through this fetch.
 *
 * Only URLs on the local server's own origin are fetched: the credential must not
 * follow an arbitrary image URL to another host.
 */
export async function fetchServerImageBlob(src: string, options: { bypassCache?: boolean; original?: boolean } = {}): Promise<Blob> {
  const path = serverImagePath(src, options.original)
  if (!path) throw new Error('Not a local-server image URL')
  // Missing files can become available between retries. Reusing a cached 404
  // would make the same error permanent even after the user adds the file.
  return options.bypassCache ? apiGetBlob(path, { cache: 'no-store' }) : apiGetBlob(path)
}

export async function fetchServerImageBlobUrl(src: string, bypassCache = false): Promise<string> {
  return URL.createObjectURL(await fetchServerImageBlob(src, { bypassCache }))
}

/**
 * The same fallback for images that arrive as sanitized HTML (rendered Markdown),
 * where there is no component to hang `onError` on: one capturing listener on the
 * container retries a failed `<img>` per element, once. Returns the detach function,
 * which also frees the object URLs it handed out.
 */
export function attachAuthedImageFallback(container: HTMLElement): () => void {
  const objectUrls: string[] = []
  let detached = false

  const onError = (event: Event) => {
    const image = event.target
    if (!(image instanceof HTMLImageElement) || image.dataset.authedFallback) return
    const src = image.getAttribute('src')
    if (!src || src.startsWith('blob:') || src.startsWith('data:')) return
    image.dataset.authedFallback = '1'
    void fetchServerImageBlobUrl(src).then((url) => {
      if (detached) {
        URL.revokeObjectURL(url)
        return
      }
      objectUrls.push(url)
      image.src = url
    }).catch(() => {
      // Not a local-server image, or refused: the browser's own broken-image state stands.
    })
  }

  // `error` does not bubble, so the listener has to capture.
  container.addEventListener('error', onError, true)
  return () => {
    detached = true
    container.removeEventListener('error', onError, true)
    for (const url of objectUrls) URL.revokeObjectURL(url)
  }
}
