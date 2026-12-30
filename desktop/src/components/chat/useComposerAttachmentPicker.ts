import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { useTranslation } from '@/i18n'
import {
  assertPhoneAttachmentBudget,
  filesToComposerAttachments,
  inlineComposerAttachment,
  selectNativeFileAttachments,
  type ComposerAttachment,
} from '@/lib/composerAttachments'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useUIStore } from '@/stores/uiStore'
import { PHONE_MESSAGE_LIMIT_BYTES, type PhoneImageSource } from '../../../../src/shared/phoneWorkspace'

function inlineBytes(attachments: readonly ComposerAttachment[]) {
  return attachments.reduce((sum, file) => sum + (file.data?.length ?? 0), 0)
}

export type ComposerAttachmentPickerOptions = {
  owner: string | number | null | undefined
  project?: string
  disabled: boolean
  attachments: readonly ComposerAttachment[]
  onClose(): void
}

/** A chooser may outlive the originating session, project or message. */
export function useComposerAttachmentPicker(
  { owner, project, disabled, attachments, onClose }: ComposerAttachmentPickerOptions,
  onAttachments: (items: ComposerAttachment[]) => void,
) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pickerOpen = useRef(false)
  const [pickerKey, setPickerKey] = useState(0)
  const lifetime = useRef<AbortController | null>(null)
  const pendingRead = useRef<Promise<void> | null>(null)
  const readCount = useRef(0)
  const [readingFiles, setReadingFiles] = useState(false)
  const attachedBytes = useRef(0)

  useLayoutEffect(() => {
    if (workspace) attachedBytes.current = inlineBytes(attachments)
  }, [attachments, workspace])

  const invalidateFiles = useCallback(() => {
    lifetime.current?.abort()
    lifetime.current = null
    pendingRead.current = null
    readCount.current = 0
    setReadingFiles(false)
    if (pickerOpen.current) {
      // Reject late changes immediately, even before React detaches the input.
      pickerOpen.current = false
      setPickerKey(key => key + 1)
    }
  }, [])
  useLayoutEffect(invalidateFiles, [invalidateFiles, connection, workspace, owner, project, disabled])
  useLayoutEffect(() => () => lifetime.current?.abort(), [])

  function currentHost() {
    return !connection.aborted && getPhoneWorkspace() === workspace
  }

  async function select(
    read: (signal: AbortSignal) => Promise<ComposerAttachment[] | null>,
    previous?: Promise<void> | null,
  ) {
    if (disabled || !currentHost()) return
    lifetime.current ??= new AbortController()
    const { signal } = lifetime.current
    const current = () => !signal.aborted && currentHost()
    if (workspace) {
      readCount.current++
      setReadingFiles(true)
    }
    try {
      if (previous) {
        await previous
        if (!current()) return
      }
      const items = await read(signal)
      if (!current()) return
      if (items === null) return chooseFiles()
      if (!items.length) return
      if (workspace) {
        // A photo and a file can finish before React commits either update.
        const total = attachedBytes.current + inlineBytes(items)
        assertPhoneAttachmentBudget(workspace.remote, total)
        attachedBytes.current = total
      }
      onAttachments(items)
    } catch (error) {
      if (!current()) return
      let message = t('permission.attachmentFailed')
      if (error instanceof DOMException && error.name === 'NotAllowedError') message = t('chat.cameraDenied')
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        const limit = PHONE_MESSAGE_LIMIT_BYTES[workspace?.remote ? 'remote' : 'lan'] / (1024 * 1024)
        message = t('chat.messageTooLarge', { limit })
      }
      useUIStore.getState().addToast({ type: 'error', message })
    } finally {
      if (workspace && !signal.aborted) {
        readCount.current--
        if (!readCount.current) setReadingFiles(false)
      }
    }
  }

  function chooseFiles() {
    pickerOpen.current = true
    fileInputRef.current?.click()
  }

  function openPicker(source?: PhoneImageSource) {
    if (disabled || !currentHost()) return
    onClose()
    if (source && workspace?.photoPicker) {
      void select(async signal => {
        const images = await workspace.pickImages(source, signal)
        return images.map(({ name, data }) => inlineComposerAttachment(name, 'image/jpeg', 'data:image/jpeg;base64,' + data))
      })
    } else if (isDesktopRuntime()) {
      void select(selectNativeFileAttachments)
    } else {
      // The browser input requires a synchronous gesture and can close without a change event.
      chooseFiles()
    }
  }

  function readFiles(files: FileList | File[]) {
    if (disabled || !files.length || !currentHost()) return
    // FileList is live. Capture it before resetting the input or waiting for a prior batch.
    const batch = Array.from(files)
    const done = select(signal => filesToComposerAttachments(batch, false, {
      signal, attachedBytes: attachedBytes.current,
    }), pendingRead.current)
    if (workspace) pendingRead.current = done
  }

  function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    if (input !== fileInputRef.current || !pickerOpen.current) return
    pickerOpen.current = false
    if (input.files) readFiles(input.files)
    input.value = ''
  }

  // Enter may arrive before the loading button paints.
  const isReadingFiles = () => readingFiles || readCount.current > 0
  return { fileInputRef, pickerKey, openPicker, handleFileSelect, readFiles, invalidateFiles, readingFiles, isReadingFiles }
}
