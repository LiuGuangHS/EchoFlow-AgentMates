import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getEchoFlowInternalDir } from '../../src/utils/echoFlowConfigRoot.js'
import { resolveManagedStoragePath } from '../../src/utils/managedStoragePath.js'

const replyCard = /^card_(\d{13})_[a-z0-9]{1,8}$/

/** An empty marker survives a process exit during submission. It cannot replay a reply. */
export class DingTalkCardReceipts {
  private readonly scope: string

  constructor(clientId: string, chatId: string, sessionId: string | null) {
    this.scope = createHash('sha256').update(JSON.stringify([clientId, chatId, sessionId])).digest('hex')
  }

  private directory(): string {
    return resolveManagedStoragePath(join(getEchoFlowInternalDir(), 'dingtalk-delivery', this.scope), 'DingTalk delivery')
  }

  begin(cardId: string): () => void {
    if (!replyCard.test(cardId)) throw new Error('Invalid DingTalk reply card ID')
    const directory = this.directory()
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const file = join(directory, cardId + '.pending')
    writeFileSync(file, '', { flag: 'wx', mode: 0o600, flush: true })
    return () => {
      try {
        unlinkSync(file)
      } catch {
        // A local cleanup failure must never change a known platform result.
        console.warn('[DingTalk][AICard] Could not clear receipt marker:', cardId)
      }
    }
  }

  describe(): string {
    try {
      const ids = readdirSync(this.directory(), { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.pending'))
        .map(entry => entry.name.slice(0, -'.pending'.length))
        .filter(id => replyCard.test(id))
        .sort().reverse()
      if (!ids.length) return ''
      const recent = ids.slice(0, 5).map(id => {
        const created = new Date(Number(id.split('_')[1])).toLocaleString('zh-CN', { hour12: false })
        return `${created} · ${id}`
      })
      return [`有 ${ids.length} 张回复卡片回执未确认，请核对钉钉聊天记录。`, ...recent].join('\n')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      return '暂时无法读取钉钉卡片回执，请核对聊天记录。'
    }
  }
}
