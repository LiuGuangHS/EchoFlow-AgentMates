import { useCallback, useLayoutEffect, useRef } from 'react'
import { useTranslation } from '@/i18n'
import { filesToComposerAttachments, inlineComposerAttachment, selectNativeFileAttachments, type ComposerAttachment } from '@/lib/composerAttachments'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useUIStore } from '@/stores/uiStore'
import { PHONE_MESSAGE_LIMIT_BYTES } from '../../../../src/shared/phoneWorkspace'

/** A chooser may outlive the originating session, project or message. */
export function useComposerAttachmentPicker({
  enabled, onChooseFiles, onAttachments,
}: {
  enabled: boolean
  onChooseFiles(): void
  onAttachments(items: ComposerAttachment[]): void
}) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const lifetime = useRef<AbortController | null>(null)
  const cancelPicker = useCallback(() => {
    lifetime.current?.abort()
    lifetime.current = null
  }, [])
  useLayoutEffect(() => cancelPicker, [cancelPicker, workspace, enabled])

  async function select(read: (signal: AbortSignal) => Promise<ComposerAttachment[] | null>) {
    if (!enabled) return
    lifetime.current ??= new AbortController()
    const { signal } = lifetime.current
    try {
      const items = await read(signal)
      if (signal.aborted) return
      if (items === null) onChooseFiles()
      else if (items.length) onAttachments(items)
    } catch (error) {
      if (signal.aborted) return
      let message = t('permission.attachmentFailed')
      if (error instanceof DOMException && error.name === 'NotAllowedError') message = t('chat.cameraDenied')
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        const limit = PHONE_MESSAGE_LIMIT_BYTES[workspace?.remote ? 'remote' : 'lan'] / (1024 * 1024)
        message = t('chat.messageTooLarge', { limit })
      }
      useUIStore.getState().addToast({ type: 'error', message })
    }
  }

  function openPicker(source?: 'camera' | 'photos') {
    if (!enabled) return
    if (source && workspace?.photoPicker) {
      void select(async signal => {
        const images = await workspace.pickImages(source, signal)
        return images.map(({ name, data }) => inlineComposerAttachment(name, 'image/jpeg', 'data:image/jpeg;base64,' + data))
      })
    } else if (isDesktopRuntime()) {
      void select(selectNativeFileAttachments)
    } else {
      onChooseFiles()
    }
  }

  function readFiles(files: FileList | File[]) {
    if (files.length) void select(() => filesToComposerAttachments(files))
  }

  return { openPicker, readFiles, cancelPicker }
}
