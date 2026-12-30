import { useRef, useState } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useComposerFiles } from './useComposerFileDrop'
import type { ComposerAttachment } from '@/lib/composerAttachments'
import * as phone from '@/lib/phoneWorkspace'
import { endConnection } from '@/api/connectionLifetime'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { useUIStore } from '@/stores/uiStore'
import { t } from '@/i18n'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useUIStore.setState({ toasts: [] })
})

function Editor({ owner = 'session', project = '/a', disabled = false, onClose = () => {} }: {
  owner?: string | number
  project?: string
  disabled?: boolean
  onClose?: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const files = useComposerFiles({ owner, project, panelRef, disabled, attachments, setAttachments, onClose })
  return <div ref={panelRef} {...files.dragHandlers} data-testid="composer" aria-busy={files.readingFiles}
    onPaste={event => files.readFiles(event.clipboardData.files)}>
    <button onClick={() => files.openPicker()}>Files</button>
    <button onClick={() => files.openPicker('camera')}>Camera</button>
    <button onClick={() => files.openPicker('photos')}>Photos</button>
    <button onClick={() => files.onTextEdit('draft', 'draft more')}>Type</button>
    <button onClick={() => files.onTextEdit('draft', 'other')}>Replace</button>
    <button onClick={files.invalidateFiles}>Send</button>
    <input key={files.pickerKey} type="file" multiple ref={files.fileInputRef} onChange={files.handleFileSelect} />
    {attachments.map(file => <button key={file.id} data-testid="attachment" data-type={file.type}
      onClick={() => setAttachments(previous => previous.filter(item => item !== file))}>{file.name}</button>)}
  </div>
}

function deferredReads() {
  const readers: FileReader[] = []
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
    readers.push(this)
  })
  return async () => act(async () => {
    for (const reader of readers) {
      Object.defineProperty(reader, 'result', { value: 'data:text/plain;base64,YQ==' })
      reader.dispatchEvent(new Event('load'))
      reader.dispatchEvent(new Event('loadend'))
    }
  })
}

function phoneEditor(remote = false) {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = remote
  workspace.photoPicker = true
  const pick = vi.spyOn(workspace, 'pickImages')
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const onClose = vi.fn()
  const view = render(<Editor onClose={onClose} />)
  return { view, pick, onClose, current }
}

it.each(['project', 'session', 'send', 'suspend', 'device', 'connection'] as const)('discards a pending camera result after %s', async change => {
  const { view, pick, current } = phoneEditor()
  let finish!: (images: { name: string; data: string }[]) => void
  pick.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  fireEvent.click(view.getByText('Camera'))
  expect(pick).toHaveBeenCalledWith('camera', expect.any(AbortSignal))
  if (change === 'project') view.rerender(<Editor project="/b" />)
  if (change === 'session') view.rerender(<Editor owner="other" />)
  if (change === 'send') fireEvent.click(view.getByText('Send'))
  if (change === 'suspend') view.rerender(<Editor disabled />)
  if (change === 'connection') act(() => endConnection())
  if (change === 'device') {
    current.mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  } else {
    expect(pick.mock.calls[0]![1].aborted).toBe(true)
  }
  await act(async () => finish([{ name: 'late.jpg', data: 'YQ==' }]))
  expect(view.queryByText('late.jpg')).toBeNull()
  expect(useUIStore.getState().toasts).toEqual([])
})

it('tracks phone submission across overlapping reads and ignores completion from a previous project', async () => {
  const { view, pick } = phoneEditor()
  const panel = view.getByTestId('composer')
  const old = Promise.withResolvers<[]>()
  const current = Promise.withResolvers<[]>()
  pick.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  fireEvent.click(view.getByText('Photos'))
  expect(panel.getAttribute('aria-busy')).toBe('true')
  view.rerender(<Editor project="/b" />)
  expect(panel.getAttribute('aria-busy')).toBe('false')
  fireEvent.click(view.getByText('Camera'))
  const finish = deferredReads()
  fireEvent.paste(panel, { clipboardData: { files: [new File(['a'], 'new.txt')] } })
  await act(async () => old.resolve([]))
  await act(async () => current.resolve([]))
  expect(panel.getAttribute('aria-busy')).toBe('true')
  await finish()
  expect(panel.getAttribute('aria-busy')).toBe('false')
  expect(view.getByText('new.txt')).toBeTruthy()
})

it('keeps cancellation silent, reports camera denial and permits a later photo', async () => {
  const { view, pick } = phoneEditor()
  pick.mockResolvedValueOnce([]).mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
    .mockResolvedValueOnce([{ name: 'next.jpg', data: 'YQ==' }])
  const camera = view.getByText('Camera')
  await act(async () => { fireEvent.click(camera) })
  expect(useUIStore.getState().toasts).toEqual([])
  fireEvent.click(camera)
  await waitFor(() => expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('chat.cameraDenied')))
  fireEvent.click(camera)
  await view.findByText('next.jpg')
})

it('discards a late desktop dialog on replacing the prompt and keeps native paths on the next selection', async () => {
  const open = vi.fn<typeof browserHost.dialogs.open>()
  let finish!: (paths: string[]) => void
  open.mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(['/project/new.txt'])
  vi.stubGlobal('desktopHost', {
    ...browserHost, isDesktop: true, kind: 'electron',
    capabilities: { ...browserHost.capabilities, dialogs: true },
    dialogs: { ...browserHost.dialogs, open },
  })
  const view = render(<Editor />)
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  fireEvent.click(view.getByText('Files'))
  fireEvent.click(view.getByText('Replace'))
  await act(async () => finish(['/project/late.txt']))
  fireEvent.click(view.getByText('Files'))
  await view.findByText('new.txt')
  expect(view.queryByText('late.txt')).toBeNull()
  expect(read).not.toHaveBeenCalled()
})

it('serializes overlapping phone batches and keeps each file captured before the input resets', async () => {
  const { view } = phoneEditor()
  const panel = view.getByTestId('composer')
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  fireEvent.drop(panel, { dataTransfer: { types: ['Files'], files: [new File(['a'], 'one.txt')] } })
  fireEvent.click(view.getByText('Files'))
  const pending = [new File(['b'], 'two.txt')]
  fireEvent.change(view.container.querySelector('input')!, { target: { files: pending } })
  pending.length = 0
  expect(read).toHaveBeenCalledTimes(1)
  await view.findByText('two.txt')
  expect(view.getAllByTestId('attachment').map(node => node.textContent)).toEqual(['one.txt', 'two.txt'])
})

it('cancels a phone read and skips the waiting batch when the same editor starts a different draft', async () => {
  const { view } = phoneEditor()
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  const paste = (name: string) => fireEvent.paste(view.getByTestId('composer'), {
    clipboardData: { files: [new File(['a'], name)] },
  })
  paste('first.txt')
  paste('waiting.txt')
  fireEvent.click(view.getByText('Send'))
  paste('next.txt')
  await view.findByText('next.txt')
  expect(read.mock.calls.map(([file]) => (file as File).name)).toEqual(['first.txt', 'next.txt'])
  expect(view.getAllByTestId('attachment')).toHaveLength(1)
  expect(useUIStore.getState().toasts).toEqual([])
})

it('accounts for a gallery image before reading another batch and releases the budget on removal', async () => {
  const { view, pick, onClose } = phoneEditor(true)
  pick.mockResolvedValueOnce([{ name: 'picture.jpg', data: 'A'.repeat(512 * 1024) }])
  fireEvent.click(view.getByText('Photos'))
  const picture = await view.findByText('picture.jpg')
  expect(picture.dataset.type).toBe('image')
  expect(pick).toHaveBeenCalledWith('photos', expect.any(AbortSignal))
  expect(onClose).toHaveBeenCalledOnce()
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  const file = new File(['fixture'], 'document.pdf')
  vi.spyOn(file, 'size', 'get').mockReturnValue(384 * 1024)
  const paste = () => fireEvent.paste(view.getByTestId('composer'), { clipboardData: { files: [file] } })
  await act(async () => { paste() })
  expect(read).not.toHaveBeenCalled()
  expect(useUIStore.getState().toasts.at(-1)?.message).toBe(t('chat.messageTooLarge', { limit: 1 }))
  fireEvent.click(picture)
  paste()
  await view.findByText('document.pdf')
})

it('keeps concurrent drop, paste and selection through typing, discards all after replacing the prompt', async () => {
  const view = render(<Editor />)
  const panel = view.getByTestId('composer')
  const begin = () => {
    const finish = deferredReads()
    fireEvent.drop(panel, { dataTransfer: { types: ['Files'], files: [new File(['a'], 'drop.txt')] } })
    fireEvent.paste(panel, { clipboardData: { files: [new File(['a'], 'paste.txt')] } })
    fireEvent.click(view.getByText('Files'))
    fireEvent.change(view.container.querySelector('input')!, { target: { files: [new File(['a'], 'file.txt')] } })
    return finish
  }
  const discard = begin()
  fireEvent.click(view.getByText('Replace'))
  await discard()
  expect(view.queryAllByTestId('attachment')).toHaveLength(0)
  const keep = begin()
  fireEvent.click(view.getByText('Type'))
  await keep()
  expect(view.getAllByTestId('attachment').map(item => item.textContent)).toEqual(['drop.txt', 'paste.txt', 'file.txt'])
})

it('detaches a superseded document input on project change before a new picker opens', async () => {
  const view = render(<Editor owner={1} />)
  fireEvent.click(view.getByText('Files'))
  const previous = view.container.querySelector('input')!
  view.rerender(<Editor owner={1} project="/b" />)
  fireEvent.click(view.getByText('Files'))
  const next = view.container.querySelector('input')!
  expect(next).not.toBe(previous)
  fireEvent.change(previous, { target: { files: [new File(['a'], 'stale.txt')] } })
  fireEvent.change(next, { target: { files: [new File(['a'], 'current.txt')] } })
  await view.findByText('current.txt')
  expect(view.queryByText('stale.txt')).toBeNull()
})

it.each(['Send', 'Replace'])('ignores a late Android FileList after %s in the same session', async action => {
  const { view } = phoneEditor()
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  const input = view.container.querySelector('input')!
  fireEvent.click(view.getByText('Files'))
  act(() => {
    fireEvent.click(view.getByText(action))
    fireEvent.change(input, { target: { files: [new File(['old'], 'old.txt')] } })
  })
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(view.getByText('Files'))
  const next = view.container.querySelector('input')!
  fireEvent.change(next, { target: { files: [new File(['new'], 'new.txt')] } })
  await view.findByText('new.txt')
  expect(view.queryByText('old.txt')).toBeNull()
})

it('keeps the existing attachment and rejects a late change after the host is replaced', async () => {
  const { view, pick, current } = phoneEditor(true)
  pick.mockResolvedValueOnce([{ name: 'first.jpg', data: 'YQ==' }])
  fireEvent.click(view.getByText('Camera'))
  await view.findByText('first.jpg')
  fireEvent.click(view.getByText('Files'))
  const input = view.container.querySelector('input')!
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  current.mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  fireEvent.change(input, { target: { files: [new File(['old'], 'old.txt')] } })
  expect(read).not.toHaveBeenCalled()
  expect(view.getAllByTestId('attachment').map(item => item.textContent)).toEqual(['first.jpg'])
})
