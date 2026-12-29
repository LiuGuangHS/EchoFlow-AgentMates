import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type DragEvent, type RefObject } from 'react'
import { getDesktopHost } from '../../lib/desktopHost'
import { isDesktopRuntime } from '../../lib/desktopRuntime'
import {
  dataTransferHasFiles,
  dataTransferToComposerAttachments,
  filesToComposerAttachments,
  getDataTransferFiles,
  pathsToComposerAttachments,
  selectNativeFileAttachments,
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
  }, [disabled])

  useLayoutEffect(() => {
    onAttachmentsRef.current = onAttachments
  }, [onAttachments])

  useEffect(() => {
    onErrorRef.current = onError
  }, [onError])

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
        onErrorRef.current?.(error)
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

type ComposerFilesOptions = {
  owner: string | number | null | undefined
  project?: string
  panelRef: RefObject<HTMLElement | null>
  disabled: boolean
  setAttachments: (update: (previous: ComposerAttachment[]) => ComposerAttachment[]) => void
}

/** A picker belongs to the draft that opened it, even before the first file is read. */
export function useComposerFiles({ owner, project, panelRef, disabled, setAttachments }: ComposerFilesOptions) {
  const generation = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const picker = useRef<number | null>(null)
  const [pickerKey, setPickerKey] = useState(0)
  const invalidateFiles = useCallback(() => {
    generation.current++
    if (picker.current !== null) {
      // A late change from a superseded chooser must not claim a newly opened one.
      picker.current = null
      setPickerKey(generation.current)
    }
  }, [])

  useLayoutEffect(invalidateFiles, [invalidateFiles, owner, project])
  useLayoutEffect(() => () => { generation.current++ }, [])

  // A document replacement may project to the same text. Appending to the
  // current prompt, including typing after an attachment-only start, is safe.
  function onTextEdit(previous: string, next: string) {
    if (previous && (previous === next || !next.startsWith(previous))) invalidateFiles()
  }

  const append = useCallback((files: ComposerAttachment[]) => {
    if (files.length) setAttachments(previous => [...previous, ...files])
  }, [setAttachments])

  function readFiles(files: File[] | FileList) {
    if (disabled) return
    const started = generation.current
    void filesToComposerAttachments(files).then(attachments => {
      if (generation.current === started) append(attachments)
    }).catch(error => console.warn('[attachments] Failed to read files', error))
  }

  const drop = useComposerFileDrop({
    panelRef, disabled, onFiles: readFiles, onAttachments: append,
    onError: error => console.warn('[attachments] Failed to read dropped files', error),
  })

  async function openPicker() {
    if (disabled) return
    const started = generation.current
    if (isDesktopRuntime()) {
      const selected = await selectNativeFileAttachments()
      if (generation.current !== started) return
      if (selected) {
        append(selected)
        return
      }
    }
    picker.current = started
    fileInputRef.current?.click()
  }

  function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const started = picker.current
    picker.current = null
    if (input.files && !disabled && (started === null || started === generation.current)) readFiles(input.files)
    input.value = ''
  }

  return { ...drop, fileInputRef, pickerKey, handleFileSelect, openPicker, readFiles, invalidateFiles, onTextEdit }
}
