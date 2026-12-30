import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type RefObject } from 'react'
import { getDesktopHost } from '../../lib/desktopHost'
import { useComposerAttachmentPicker, type ComposerAttachmentPickerOptions } from './useComposerAttachmentPicker'
import {
  dataTransferHasFiles,
  dataTransferToComposerAttachments,
  getDataTransferFiles,
  pathsToComposerAttachments,
  type ComposerAttachment,
} from '../../lib/composerAttachments'

type DesktopDropPosition = {
  x: number
  y: number
}

type DesktopDragDropPayload =
  | { type: 'enter'; paths: string[]; position: DesktopDropPosition }
  | { type: 'over'; position: DesktopDropPosition }
  | { type: 'drop'; paths: string[]; position: DesktopDropPosition }
  | { type: 'leave' }
  | { type: 'cancel' }

type DesktopDragDropEvent = {
  payload: DesktopDragDropPayload
}

type UseComposerFileDropOptions = {
  disabled?: boolean
  panelRef: RefObject<HTMLElement | null>
  onFiles?: (files: File[]) => void
  onAttachments: (attachments: ComposerAttachment[]) => void
  onError?: (error: unknown) => void
}

function isPointInsideElement(element: HTMLElement | null, position: DesktopDropPosition): boolean {
  if (!element) return false
  const rect = element.getBoundingClientRect()
  return (
    position.x >= rect.left &&
    position.x <= rect.right &&
    position.y >= rect.top &&
    position.y <= rect.bottom
  )
}

export function useComposerFileDrop({
  disabled = false,
  panelRef,
  onFiles,
  onAttachments,
  onError,
}: UseComposerFileDropOptions) {
  const [isDragActive, setIsDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const disabledRef = useRef(disabled)
  const onAttachmentsRef = useRef(onAttachments)
  const onErrorRef = useRef(onError)

  useLayoutEffect(() => {
    disabledRef.current = disabled
    onAttachmentsRef.current = onAttachments
    onErrorRef.current = onError
  }, [disabled, onAttachments, onError])

  useEffect(() => {
    const host = getDesktopHost()
    if (!host.isDesktop) return

    let disposed = false
    let unlisten: (() => void) | undefined

    void host.webview
      .onDragDropEvent((event) => {
        if (disposed) return

        const payload = (event as DesktopDragDropEvent).payload
        if (payload.type === 'cancel' || payload.type === 'leave') {
          dragDepthRef.current = 0
          setIsDragActive(false)
          return
        }

        const isInside = isPointInsideElement(panelRef.current, payload.position)
        if (payload.type === 'enter' || payload.type === 'over') {
          setIsDragActive(!disabledRef.current && isInside)
          return
        }

        dragDepthRef.current = 0
        setIsDragActive(false)
        if (disabledRef.current || !isInside) return

        const attachments = pathsToComposerAttachments(payload.paths)
        if (attachments.length > 0) onAttachmentsRef.current(attachments)
      })
      .then((nextUnlisten) => {
        if (disposed) {
          nextUnlisten()
          return
        }
        unlisten = nextUnlisten
      })
      .catch((error) => {
        if (!disposed) onErrorRef.current?.(error)
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [panelRef])

  const onDragEnter = useCallback((event: DragEvent) => {
    if (disabled || !dataTransferHasFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    dragDepthRef.current += 1
    setIsDragActive(true)
  }, [disabled])

  const onDragOver = useCallback((event: DragEvent) => {
    if (disabled || !dataTransferHasFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setIsDragActive(true)
  }, [disabled])

  const onDragLeave = useCallback((event: DragEvent) => {
    if (disabled || !dataTransferHasFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragActive(false)
  }, [disabled])

  const onDrop = useCallback((event: DragEvent) => {
    if (disabled || !dataTransferHasFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDragActive(false)

    if (onFiles) {
      onFiles(getDataTransferFiles(event.dataTransfer))
      return
    }
    void dataTransferToComposerAttachments(event.dataTransfer)
      .then((attachments) => {
        if (attachments.length > 0) onAttachments(attachments)
      })
      .catch((error) => {
        onError?.(error)
      })
  }, [disabled, onFiles, onAttachments, onError])

  return {
    isDragActive,
    dragHandlers: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
  }
}

type ComposerFilesOptions = ComposerAttachmentPickerOptions & {
  panelRef: RefObject<HTMLElement | null>
  setAttachments: (update: (previous: ComposerAttachment[]) => ComposerAttachment[]) => void
}

/** Picker, drop and paste share the originating draft's lifetime. */
export function useComposerFiles({ panelRef, setAttachments, ...options }: ComposerFilesOptions) {
  const append = useCallback((files: ComposerAttachment[]) => {
    setAttachments(previous => [...previous, ...files])
  }, [setAttachments])
  const picker = useComposerAttachmentPicker(options, append)
  const drop = useComposerFileDrop({
    panelRef, disabled: options.disabled, onFiles: picker.readFiles, onAttachments: append,
    onError: error => console.warn('[attachments] Failed to read dropped files', error),
  })

  // A document replacement may project to the same text. Appending to the
  // current prompt, including typing after an attachment-only start, is safe.
  function onTextEdit(previous: string, next: string) {
    if (previous && (previous === next || !next.startsWith(previous))) picker.invalidateFiles()
  }

  return { ...drop, ...picker, onTextEdit }
}
