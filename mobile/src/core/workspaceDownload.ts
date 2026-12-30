import type { FetchCredentials } from './client'
import { connectionHeaders } from './connection'
import type { Host } from './types'
import { PRODUCT_CLI_COMMAND } from '../config/productIdentity.generated'

export type DownloadFetch = (
  url: string,
  init: RequestInit
) => Promise<
  Pick<Response, 'ok' | 'status' | 'url' | 'redirected' | 'body'> & {
    headers: { get(name: string): string | null }
  }
>
const maxBytes = 20 * 1024 * 1024
const sizeLimitMessage = '文件超过 20 MB，暂时无法下载'

export async function downloadWorkspaceFile(
  host: Host,
  credential: string,
  sessionId: string,
  path: string,
  adapter: DownloadFetch,
  signal?: AbortSignal,
  credentials: FetchCredentials = 'omit'
) {
  const url = new URL(
    `/api/sessions/${encodeURIComponent(sessionId)}/workspace/download?path=${encodeURIComponent(path)}`,
    host.url
  )
  const response = await adapter(url.toString(), {
    headers: connectionHeaders(host, credential),
    redirect: 'error',
    credentials,
    signal,
  })
  if (
    response.redirected ||
    (response.url &&
      new URL(response.url).origin !== new URL(host.url).origin) ||
    (response.status >= 300 && response.status < 400)
  )
    throw new Error('文件下载重定向已拒绝')
  if (response.status === 413 || (response.ok && Number(response.headers.get('content-length')) > maxBytes)) {
    await response.body?.cancel()
    throw new Error(sizeLimitMessage)
  }
  if (!response.ok) throw new Error(`文件无法下载 (${response.status})`)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('文件下载内容不可用')
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error(sizeLimitMessage)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    bytes,
    mimeType:
      response.headers.get('content-type')?.split(';')[0] ||
      'application/octet-stream',
    name: exportFileName(path),
  }
}

const utf8 = new TextEncoder()

function utf8Prefix(value: string, budget: number) {
  if (utf8.encode(value).length <= budget) return value
  let prefix = ''
  for (const point of value) {
    budget -= utf8.encode(point).length
    if (budget < 0) break
    prefix += point
  }
  return prefix
}

/** Android counts the extension and the copy number in the 255-byte filename limit. */
export function workspaceFileName(name: string, index = 0) {
  const suffix = index ? ` (${index})` : ''
  const budget = 255 - suffix.length
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    const extension = name.slice(dot)
    const stem = utf8Prefix(name.slice(0, dot), budget - utf8.encode(extension).length)
    if (stem) return stem + suffix + extension
  }
  // An oversized extension can leave no room for even the first character.
  return utf8Prefix(name, budget) + suffix
}

export function exportFileName(path: string) {
  const name = path
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f<>:"|?*]/g, '_')
  return name && name !== '.' && name !== '..' ? workspaceFileName(name) : `${PRODUCT_CLI_COMMAND}-file`
}
