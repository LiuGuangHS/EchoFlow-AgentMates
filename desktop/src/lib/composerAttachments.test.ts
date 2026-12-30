import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserHost } from './desktopHost/browserHost'
import * as phone from './phoneWorkspace'
import type { WorkspaceChatReference } from '@/stores/workspaceChatContextStore'
import {
  composerMessageAttachments,
  filesToComposerAttachments,
  getDataTransferFiles,
  pathToComposerAttachment,
  selectNativeFileAttachments,
  workspaceReferenceToAttachment,
} from './composerAttachments'

describe('composer attachment payloads', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'desktopHost')
  })

  it('keeps roles and selection-only paths out of command uploads across draft recovery', () => {
    const { payload, displayAttachments } = composerMessageAttachments([], [
      { id: 'a', kind: 'chat-selection', sourceRole: 'assistant', name: 'Answer', path: '', quote: 'question' },
      { id: 'b', kind: 'code-selection', name: 'app.ts', path: 'src/app.ts', lineStart: 8, quote: 'sample', contextOnly: true },
    ])
    expect(payload).toEqual([])
    expect(displayAttachments).toMatchObject([
      { referenceKind: 'chat-selection', sourceRole: 'assistant', quote: 'question' },
      { referencePath: 'src/app.ts', quote: 'sample' },
    ])
    expect(displayAttachments[1]?.path).toBeUndefined()
  })

  it('preserves the review preview and directory markers without leaking editor metadata into a retry', () => {
    const review: WorkspaceChatReference = {
      id: 'r', kind: 'code-comment', name: 'app.ts', path: 'src/app.ts', absolutePath: '/repo/src/app.ts',
      source: { kind: 'staged' }, snapshot: 'snapshot-2', version: 2, hunkId: 'hunk-1',
      diffSide: 'old', lineStart: 3, lineEnd: 5, note: 'explain deletion', quote: 'old code',
    }
    const directory: WorkspaceChatReference = {
      id: 'd', kind: 'file', name: 'icons.png', path: 'icons.png', absolutePath: '/repo/icons.png', isDirectory: true,
    }
    const quote: WorkspaceChatReference = {
      id: 'q', kind: 'chat-selection', name: 'Source', path: 'private', quote: 'only in the prompt',
    }
    const image = { id: 'i', type: 'image' as const, name: 'photo.jpg', data: 'data:image/jpeg;base64,YQ==' }
    const upload = { id: 'f', type: 'file' as const, name: 'saved', path: '/repo/saved', isDirectory: true }
    const { payload, displayAttachments } = composerMessageAttachments(
      [{ ...image, previewUrl: image.data }, upload], [review, directory, quote],
    )
    expect(workspaceReferenceToAttachment(review)).toMatchObject({
      id: review.id, review: { snapshot: review.snapshot, version: review.version },
    })
    expect(payload).toEqual([
      { type: 'image', name: 'photo.jpg', data: image.data },
      { type: 'file', name: 'saved', path: upload.path, isDirectory: true },
      { type: 'file', name: review.name, path: review.absolutePath, lineStart: 3, lineEnd: 5, note: review.note, quote: review.quote },
      { type: 'file', name: directory.name, path: directory.absolutePath, isDirectory: true },
    ])
    // PhoneWorkspace.saveQueue stores a single copy of an upload by object identity.
    expect(displayAttachments[0]).toBe(payload[0])
    expect(displayAttachments[2]).toEqual({
      type: 'file', name: review.name, path: review.path, lineStart: 3, lineEnd: 5, note: review.note,
      quote: review.quote, diffSide: review.diffSide, hunkId: review.hunkId,
    })
    expect(displayAttachments[3]).toMatchObject({ path: directory.path, isDirectory: true })
    expect(displayAttachments[4]).toEqual({ type: 'file', name: quote.name, referenceKind: 'chat-selection', quote: quote.quote })
  })

  it.each([
    { remote: true, fileSize: 384 * 1024 },
    { remote: false, fileSize: 3 * 1024 * 1024 },
  ])('rejects a phone batch whose base64 alone fills the message before reading any file (remote=$remote)', async ({ remote, fileSize }) => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = remote
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const files = ['one.bin', 'two.bin'].map(name => {
      const file = new File(['small fixture'], name)
      vi.spyOn(file, 'size', 'get').mockReturnValue(fileSize)
      return file
    })

    await expect(filesToComposerAttachments(files)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(read).not.toHaveBeenCalled()
  })

  it('counts the data URL and the existing attachment before reading a near-limit phone file', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const file = new File(['a'], 'tiny.png', { type: 'image/png' })
    const batch = filesToComposerAttachments([file], false, { attachedBytes: 1024 * 1024 - 24 })
    await expect(batch).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(read).not.toHaveBeenCalled()
  })

  it('reads phone files one at a time in selection order and cancels the rest on invalidation', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const files = ['one.txt', 'two.txt'].map(name => new File([name], name))
    const batch = filesToComposerAttachments(files)
    expect(read).toHaveBeenCalledTimes(1)
    expect(await batch).toMatchObject([
      { name: 'one.txt', data: 'data:application/octet-stream;base64,b25lLnR4dA==' },
      { name: 'two.txt', data: 'data:application/octet-stream;base64,dHdvLnR4dA==' },
    ])
    expect(read).toHaveBeenCalledTimes(2)

    const controller = new AbortController()
    const cancelled = filesToComposerAttachments(files, false, { signal: controller.signal })
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('keeps many selected desktop project files as paths instead of request-body data', () => {
    const projectRoot = '/tmp/agentmates-issue-444-regression'
    const files = Array.from({ length: 12 }, (_, index) => (
      `${projectRoot}/assets/large-${index + 1}.bin`
    ))

    const oldInlineAttachments = files.map((filePath) => ({
      type: 'file',
      name: filePath.split('/').pop(),
      data: `data:application/octet-stream;base64,${'A'.repeat(256 * 1024)}`,
      mimeType: 'application/octet-stream',
    }))
    const oldInlinePayload = JSON.stringify({
      type: 'user_message',
      content: 'analyze these files',
      attachments: oldInlineAttachments,
    })

    const pathOnlyAttachments = files.map(pathToComposerAttachment)
    const pathOnlyPayload = JSON.stringify({
      type: 'user_message',
      content: 'analyze these files',
      attachments: pathOnlyAttachments,
    })

    expect(oldInlinePayload.length).toBeGreaterThan(3 * 1024 * 1024)
    expect(pathOnlyPayload.length).toBeLessThan(3 * 1024)
    expect(pathOnlyAttachments.every((attachment) => attachment.path && !attachment.data)).toBe(true)
  })

  it('selects native file attachments through the injected desktop host', async () => {
    const open = vi.fn().mockResolvedValue(['/workspace/a.txt', '/workspace/b.log'])
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        dialogs: true,
      },
      dialogs: {
        ...browserHost.dialogs,
        open,
      },
    }

    const attachments = await selectNativeFileAttachments()

    expect(open).toHaveBeenCalledWith({ multiple: true, directory: false })
    expect(attachments?.map((attachment) => attachment.path)).toEqual([
      '/workspace/a.txt',
      '/workspace/b.log',
    ])
  })

  it('reads an inline question image without sharing the desktop file path', async () => {
    window.desktopHost = {
      ...browserHost, kind: 'electron', isDesktop: true,
      files: { ...browserHost.files, getPathForFile: () => '/workspace/photo.png' },
    }
    const file = new File(['pixels'], 'photo.png', { type: 'image/png' })
    const [image] = await filesToComposerAttachments([file], true)
    expect(image?.data).toMatch(/^data:image\/png;base64,/)
    expect(image?.path).toBeUndefined()
  })

  it('keeps pasted desktop files as native path attachments across common file types', async () => {
    const nativePaths = new Map<File, string>()
    const files = [
      new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
      new File(['pdf'], 'brief.pdf', { type: 'application/pdf' }),
      new File(['docx'], 'proposal.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ]
    nativePaths.set(files[0]!, 'C:\\Users\\Nanmi\\Desktop\\notes.md')
    nativePaths.set(files[1]!, 'C:\\Users\\Nanmi\\Desktop\\brief.pdf')
    nativePaths.set(files[2]!, 'C:\\Users\\Nanmi\\Desktop\\proposal.docx')
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      files: {
        getPathForFile: file => nativePaths.get(file) ?? '',
      },
    }

    const attachments = await filesToComposerAttachments(files)

    expect(attachments.map(({ name, path, data }) => ({ name, path, data }))).toEqual([
      { name: 'notes.md', path: 'C:\\Users\\Nanmi\\Desktop\\notes.md', data: undefined },
      { name: 'brief.pdf', path: 'C:\\Users\\Nanmi\\Desktop\\brief.pdf', data: undefined },
      { name: 'proposal.docx', path: 'C:\\Users\\Nanmi\\Desktop\\proposal.docx', data: undefined },
    ])
  })

  it('classifies pasted desktop images as image attachments without inlining their bytes', async () => {
    const nativePaths = new Map<File, string>()
    const files = [
      new File(['png'], 'screenshot.PNG', { type: 'image/png' }),
      new File(['jpg'], '6代码仓库.jpg', { type: 'image/jpeg' }),
      new File(['webp'], 'hero.webp', { type: 'image/webp' }),
      new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
    ]
    nativePaths.set(files[0]!, '/Users/nanmi/Desktop/screenshot.PNG')
    nativePaths.set(files[1]!, '/Users/nanmi/Desktop/6代码仓库.jpg')
    nativePaths.set(files[2]!, 'C:\\Users\\Nanmi\\Desktop\\hero.webp')
    nativePaths.set(files[3]!, '/Users/nanmi/Desktop/notes.md')
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      files: {
        getPathForFile: file => nativePaths.get(file) ?? '',
      },
    }

    const attachments = await filesToComposerAttachments(files)

    expect(attachments.map(({ name, type, path, data, previewUrl }) => ({ name, type, path, data, previewUrl }))).toEqual([
      { name: 'screenshot.PNG', type: 'image', path: '/Users/nanmi/Desktop/screenshot.PNG', data: undefined, previewUrl: undefined },
      { name: '6代码仓库.jpg', type: 'image', path: '/Users/nanmi/Desktop/6代码仓库.jpg', data: undefined, previewUrl: undefined },
      { name: 'hero.webp', type: 'image', path: 'C:\\Users\\Nanmi\\Desktop\\hero.webp', data: undefined, previewUrl: undefined },
      { name: 'notes.md', type: 'file', path: '/Users/nanmi/Desktop/notes.md', data: undefined, previewUrl: undefined },
    ])
  })

  it('keeps formats the server cannot inline as file attachments', () => {
    // `type: 'image'` makes ConversationService inline the bytes as an image block,
    // which the API rejects for these media types — they stay path references.
    expect(pathToComposerAttachment('/Users/nanmi/Desktop/logo.svg').type).toBe('file')
    expect(pathToComposerAttachment('/Users/nanmi/Desktop/photo.avif').type).toBe('file')
    expect(pathToComposerAttachment('/Users/nanmi/Desktop/icon.ico').type).toBe('file')
  })

  it('reads clipboard files from DataTransfer items when the files list is empty', () => {
    const markdown = new File(['# Notes'], 'notes.md', { type: 'text/markdown' })
    const dataTransfer = {
      files: [],
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => markdown },
      ],
    } as unknown as DataTransfer

    expect(getDataTransferFiles(dataTransfer)).toEqual([markdown])
  })

  it('keeps every clipboard item when the browser files list is incomplete', () => {
    const markdown = new File(['# Notes'], 'notes.md', { type: 'text/markdown' })
    const spreadsheet = new File(['name,total'], 'budget.csv', { type: 'text/csv' })
    const dataTransfer = {
      files: [markdown],
      items: [
        { kind: 'file', getAsFile: () => markdown },
        { kind: 'file', getAsFile: () => spreadsheet },
      ],
    } as unknown as DataTransfer

    expect(getDataTransferFiles(dataTransfer)).toEqual([markdown, spreadsheet])
  })
})
