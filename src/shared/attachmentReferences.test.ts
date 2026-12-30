import { expect, test } from 'bun:test'
import { imageUpload, isInlineImageAttachment, restoreFileReferences, uploadName } from './attachmentReferences'

test('attachment classification respects folders and uses the source path ahead of the display name', () => {
  expect(isInlineImageAttachment({ type: 'image', isDirectory: true, mimeType: 'image/png', name: 'photos.png' })).toBe(false)
  expect(isInlineImageAttachment({ type: 'file', path: '/notes.txt', name: 'photo.png' })).toBe(false)
  expect(isInlineImageAttachment({ type: 'file', path: '/photo.JPG' })).toBe(true)
})

test('uploaded names follow the encoded format and preserve the fallback for unnamed files', () => {
  const photo = { type: 'image' as const, name: 'photo 1.JPG' }
  expect(imageUpload(photo, 'image/webp')).toEqual({ extension: 'webp', name: 'photo_1.webp' })
  expect(imageUpload(photo, 'image/jpg')).toEqual({ extension: 'jpeg', name: 'photo_1.jpeg' })
  expect(uploadName({ type: 'file' }, 'bin')).toBe('file-attachment.bin')
  expect(imageUpload({ type: 'image' }, 'image/png').name).toBe('image-attachment.png')
})

test('file reference replay strips the upload identifier only inside upload directories', () => {
  const name = '05e54b73-79e2-4959-9c8c-ef69b81d61ba-photo.jpeg'
  for (const path of ['/uploads/session/' + name, 'C:\\uploads\\session\\' + name, '/docs/' + name]) {
    const display = restoreFileReferences('@"' + path + '" Please analyze the attached image.')
    expect(display.text).toBe('')
    expect(display.attachments).toEqual([{ type: 'image', name: path.startsWith('/docs/') ? name : 'photo.jpeg', path }])
  }
})
