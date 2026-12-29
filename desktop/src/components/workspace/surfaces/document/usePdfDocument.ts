import { useCallback, useEffect, useRef, useState } from 'react'
import { PdfError, type PdfDocumentHandle, type PdfEngine } from './pdfEngine'
import type { PageSize } from './pdfLayout'

// Bound both the number of requests in flight and how far ahead a slow page can queue work.
const PAGE_SIZE_BATCH = 8

/** A document that is open, with every page's natural size (so the column can be laid out at once). */
export type OpenPdf = {
  doc: PdfDocumentHandle
  sizes: PageSize[]
}

export type PdfDocumentState = {
  /**
   * The document to show. It stays in place while a newer version of the same file
   * opens, and is only replaced once the new one is ready.
   */
  current: OpenPdf | null
  /**
   * Why the newest version could not be opened. With `current` set, that is the
   * previous version, still on screen; without, there is nothing to show.
   */
  error: PdfError | null
  retry: () => void
}

function toPdfError(reason: unknown): PdfError {
  if (reason instanceof PdfError) return reason
  return new PdfError('invalid', reason instanceof Error ? reason.message : String(reason), reason)
}

function close(doc: PdfDocumentHandle | null): void {
  void doc?.destroy().catch(() => undefined)
}

/**
 * Open the PDF in `blob` with `engine`, and keep it open for as long as it is shown.
 *
 * A file that an agent is still writing produces a stream of versions, some of them
 * half a PDF. Each new `blob` is opened off to the side: the reader keeps the
 * version they are looking at until the next one is fully open, and a version that
 * will not open changes nothing but the note under the page.
 */
export function usePdfDocument(engine: PdfEngine, blob: Blob): PdfDocumentState {
  const [current, setCurrent] = useState<OpenPdf | null>(null)
  const [error, setError] = useState<PdfError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const awaitingCommit = useRef<PdfDocumentHandle | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let measuring: PdfDocumentHandle | null = null
    setError(null)

    void (async () => {
      try {
        // Our own copy: pdf.js transfers the buffer it is given to its worker, and
        // the Blob is still needed for the next tab switch.
        const bytes = await blob.arrayBuffer()
        if (signal.aborted) return
        const document = await engine.open(new Uint8Array(bytes), signal)
        if (signal.aborted) return close(document)
        measuring = document
        const { numPages } = document
        if (numPages < 1) throw new PdfError('invalid', 'The PDF has no pages')

        const sizes: PageSize[] = []
        for (let start = 0; start < numPages; start += PAGE_SIZE_BATCH) {
          const length = Math.min(PAGE_SIZE_BATCH, numPages - start)
          const batch = await Promise.all(Array.from({ length }, (_, index) => document.pageSize(start + index + 1)))
          if (signal.aborted) return
          sizes.push(...batch)
        }
        measuring = null
        awaitingCommit.current = document
        setCurrent({ doc: document, sizes })
      } catch (reason) {
        if (signal.aborted) return
        close(measuring)
        measuring = null
        setError(toPdfError(reason))
      }
    })()

    return () => {
      controller.abort()
      close(measuring)
    }
  }, [engine, blob, attempt])

  // The document on screen is closed when it is replaced or the viewer goes away.
  // After the commit that swaps it out, so pages still drawing from it are cancelled first.
  useEffect(() => {
    if (!current) return
    awaitingCommit.current = null
    return () => close(current.doc)
  }, [current])

  // A viewer can unmount after setCurrent but before the effect above takes ownership.
  useEffect(() => () => close(awaitingCommit.current), [])

  const retry = useCallback(() => setAttempt((count) => count + 1), [])

  return { current, error, retry }
}
