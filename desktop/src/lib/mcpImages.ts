import { getBaseUrl } from '@/api/client'
import { isPhoneWorkspaceMode } from './phoneWorkspace'
import { isPublicAccessRuntime } from './publicAccessRuntime'
import {
  TOOL_RESULT_IMAGE_MAX_BYTES,
  TOOL_RESULT_IMAGE_MAX_COUNT,
  TOOL_RESULT_IMAGE_MEDIA_TYPES,
  TOOL_RESULT_IMAGES_MAX_TOTAL_BYTES,
  type ToolResultImage,
  type ToolResultImageMediaType,
} from './toolResultContent'
import { splitTextByUrls } from './urlBoundary'

const IMAGE_FIELD = /^(?:images?|thumbnail|cover|poster|screenshot)(?:_?url)?$/i
const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif)$/i
const MAX_TEXT = 128 * 1024
const MAX_NODES = 512

function externalUrl(raw: string): URL | null {
  if (raw.length > 8192 || !/^https:\/\//i.test(raw) || /[\s\\]/.test(raw)) return null
  try {
    const url = new URL(raw)
    const host = url.hostname.replace(/\.$/, '')
    // Restrict previews to named HTTPS hosts outside the renderer and its API.
    if (url.username || url.password || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(host) ||
      /\.(?:localhost|local|lan|internal|home|arpa|onion)$/.test(host) ||
      host === new URL(getBaseUrl()).hostname.replace(/\.$/, '') ||
      host === window.location.hostname.replace(/\.$/, '') ||
      /\.svgz?$/i.test(decodeURIComponent(url.pathname))) return null
    url.hash = ''
    return url
  } catch {
    return null
  }
}

/** Links share the tool's image limits. Only one external preview is open at a time. */
export function extractMcpImages(content: unknown, inline: readonly ToolResultImage[]) {
  const used = inline.reduce((sum, { data }) => {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    return sum + Math.floor((data.length - padding) * 3 / 4)
  }, 0)
  const maxBytes = Math.min(TOOL_RESULT_IMAGE_MAX_BYTES, TOOL_RESULT_IMAGES_MAX_TOTAL_BYTES - used)
  const capacity = TOOL_RESULT_IMAGE_MAX_COUNT - inline.length
  const urls = new Map<string, URL>()
  const embedded = new Set<string>()
  let remaining = MAX_TEXT
  let nodes = MAX_NODES

  function add(value: string, explicit: boolean) {
    const url = externalUrl(value)
    if (url && !embedded.has(url.href) && (explicit || IMAGE_PATH.test(url.pathname))) urls.set(url.href, url)
  }

  function text(value: string, depth: number) {
    if (value.length > remaining) return
    remaining -= value.length
    const json = value.trim().replace(/^Structured content:\s*/, '')
    if (json.startsWith('{') || (json.startsWith('[') && !json.startsWith('[Resource '))) {
      try {
        visit(JSON.parse(json), depth + 1, 'data')
      } catch {
        // Incomplete JSON stays in the transcript. Do not guess at partial links.
      }
      return
    }
    for (const part of splitTextByUrls(value)) {
      if (urls.size >= capacity) break
      if (part.type === 'url') add(part.value, false)
    }
  }

  function visit(value: unknown, depth: number, kind: 'block' | 'image' | 'url' | 'data') {
    if (--nodes < 0 || depth > 10 || urls.size >= capacity) return
    if (typeof value === 'string') {
      if (kind === 'block') text(value, depth)
      if (kind === 'image' || kind === 'url') add(value, kind === 'image')
      return
    }
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) {
        if (nodes <= 0 || urls.size >= capacity) break
        visit(item, depth + 1, kind)
      }
      return
    }
    const row = value as Record<string, unknown>
    // Image blocks, including unsupported sources, belong to the inline extractor.
    if (row.type === 'image') return
    for (const key in row) {
      if (nodes <= 0 || urls.size >= capacity) break
      if (!Object.prototype.hasOwnProperty.call(row, key)) continue
      if (kind === 'block' && (key === 'content' || key === 'text')) visit(row[key], depth + 1, 'block')
      else if (IMAGE_FIELD.test(key)) visit(row[key], depth + 1, 'image')
      else if (/^(url|uri|src)$/i.test(key)) visit(row[key], depth + 1, kind === 'image' ? 'image' : 'url')
      else visit(row[key], depth + 1, 'data')
    }
  }

  try {
    if (maxBytes > 0 && capacity > 0) {
      // The MCP client puts a resource's URI immediately before its inline
      // picture. The same URI may also appear in the structured output.
      const blocks = Array.isArray(content) ? content : (content as { content?: unknown } | null)?.content
      if (inline.length && Array.isArray(blocks)) {
        for (let i = 1; i < Math.min(blocks.length, MAX_NODES); i++) {
          if (blocks[i]?.type !== 'image') continue
          const prefix = blocks[i - 1]?.text
          if (typeof prefix !== 'string' || prefix.length > MAX_TEXT) continue
          const uri = /^\[Resource from .+? at (https:\/\/\S+)\]\s*$/i.exec(prefix)?.[1]
          const url = uri && externalUrl(uri)
          if (url) embedded.add(url.href)
        }
      }
      visit(content, 0, 'block')
    }
  } catch {
    urls.clear()
  }
  return { urls: [...urls.values()], maxBytes }
}

function matchesHeader(type: ToolResultImageMediaType, header: string): boolean {
  switch (type) {
    case 'image/png': return header.startsWith('\x89PNG\r\n\x1a\n')
    case 'image/jpeg': return header.startsWith('\xff\xd8\xff')
    case 'image/webp': return header.startsWith('RIFF') && header.slice(8) === 'WEBP'
    case 'image/gif': return header.startsWith('GIF87a') || header.startsWith('GIF89a')
  }
}

/** Recheck the current connection after confirmation. Never use the authenticated API client. */
export async function fetchMcpImage(link: URL, maxBytes: number, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  const target = externalUrl(link.href)
  const limit = Math.min(maxBytes, TOOL_RESULT_IMAGE_MAX_BYTES)
  if (!target || !(limit > 0) || isPhoneWorkspaceMode() || isPublicAccessRuntime()) {
    throw new Error('Invalid image link')
  }
  const response = await fetch(target.href, {
    signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
  })
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  const type = TOOL_RESULT_IMAGE_MEDIA_TYPES.find(value => value === mime)
  if (signal.aborted || !response.ok || !response.body || response.redirected || !type ||
    Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Unsupported image response')
  }

  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const parts: BlobPart[] = []
  let size = 0
  let header = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('Image is too large')
      }
      if (header.length < 12) header += String.fromCharCode(...value.subarray(0, 12 - header.length))
      parts.push(new Uint8Array(value))
    }
    if (!matchesHeader(type, header)) throw new Error('Invalid image content')
    return new Blob(parts, { type })
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}
