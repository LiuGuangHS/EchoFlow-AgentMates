import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as baileys from '@whiskeysockets/baileys'
import { AttachmentStore } from '../../common/attachment/attachment-store.js'
import { WhatsAppMediaService } from '../media.js'
import type { WhatsAppSocket } from '../session.js'

test('returns the published path when another download claims the suggested name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'whatsapp-media-'))
  try {
    const store = new AttachmentStore({ root })
    const suggested = store.resolvePath('whatsapp', 'session', 'report.pdf')
    await writeFile(suggested, 'earlier')
    using pathHint = spyOn(store, 'resolvePath').mockReturnValue(suggested)
    using download = spyOn(baileys, 'downloadMediaMessage').mockResolvedValue(Buffer.from('later'))
    const service = new WhatsAppMediaService({} as WhatsAppSocket, store)
    const local = await service.downloadMessageMedia({
      key: { id: 'test' },
      message: { documentMessage: { fileName: 'report.pdf', mimetype: 'application/pdf' } },
    }, () => 'session')
    expect(local?.name).toBe('report.pdf')
    expect(await readFile(local!.path, 'utf8')).toBe('later')
    expect(await readFile(suggested, 'utf8')).toBe('earlier')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
