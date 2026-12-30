import { isResearchDoi } from './researchCitations'

export type CrossrefResult =
  | { status: 'found'; title: string; year?: number }
  | { status: 'missing' | 'limited' | 'failed' | 'timeout' }

const MAX_RECORD_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 10_000
const REQUEST_INTERVAL_MS = 250

// Only an explicit click enqueues a lookup. Share the public pool across
// visible answers and avoid a burst of requests on a fast connection.
let pending = Promise.resolve()
let nextRequestAt = 0

export function lookupCrossref(doi: string, signal: AbortSignal): Promise<CrossrefResult> {
  if (!isResearchDoi(doi)) return Promise.resolve({ status: 'failed' })
  const task = pending.then(async (): Promise<CrossrefResult> => {
    if (signal.aborted) return { status: 'failed' }
    const delay = nextRequestAt - performance.now()
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    if (signal.aborted) return { status: 'failed' }
    nextRequestAt = performance.now() + REQUEST_INTERVAL_MS
    return requestRecord(doi, signal)
  })
  pending = task.then(() => undefined, () => undefined)
  return task
}

async function requestRecord(doi: string, signal: AbortSignal): Promise<CrossrefResult> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch('https://api.crossref.org/works/' + encodeURIComponent(doi), {
      signal: controller.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
    })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_RECORD_BYTES) {
      await response.body?.cancel()
      if (response.status === 404) return { status: 'missing' }
      if (response.status === 429) return { status: 'limited' }
      return { status: 'failed' }
    }
    const record = await readRecord(response.body)
    if (controller.signal.aborted) return { status: 'timeout' }
    const work = record?.message
    const title = Array.isArray(work?.title) ? work.title[0] : undefined
    if (record?.status !== 'ok' || typeof work?.DOI !== 'string' || work.DOI.toLowerCase() !== doi.toLowerCase()
      || typeof title !== 'string' || !title.trim()) {
      return { status: 'failed' }
    }
    const year = work.issued?.['date-parts']?.[0]?.[0]
    return {
      status: 'found',
      title: title.trim().slice(0, 512),
      ...(Number.isInteger(year) && year > 0 && year < 10000 && { year }),
    }
  } catch {
    return { status: controller.signal.aborted && !signal.aborted ? 'timeout' : 'failed' }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

async function readRecord(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      size += value.byteLength
      if (size > MAX_RECORD_BYTES) {
        await reader.cancel()
        return
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}
