import type { ChildProcess } from 'node:child_process'
import { parseWechatStatus, REMOTE_IM_PROTOCOL, type WechatChannelStatus } from '../../../src/server/services/remoteHostProtocol'

/** A sidecar can query or restart its own configured adapters. No commands, arguments or paths cross IPC. */
export class RemoteImHost {
  private adapters = new Map<ChildProcess, string>()
  private wechat = new Map<ChildProcess, WechatChannelStatus>()
  private releases = new Set<() => void>()
  private detach?: () => void

  constructor(private restart: () => Promise<void>) {}

  track(child: ChildProcess, platform: string) {
    this.adapters.set(child, platform)
    let buffer = ''
    const read = (chunk: Buffer) => {
      const lines = (buffer + chunk.toString()).split('\n')
      buffer = lines.pop()!.slice(-1024)
      for (const line of lines) {
        if (!line.startsWith('{"type":"wechat_channel",') || line.length > 1024) continue
        try {
          const status = parseWechatStatus(JSON.parse(line))
          if (status) this.wechat.set(child, status)
        } catch { continue }
      }
    }
    if (platform === 'wechat') {
      this.wechat.set(child, { state: 'connecting' })
      child.stdout?.on('data', read)
    }
    const remove = () => {
      this.releases.delete(remove)
      child.stdout?.off('data', read)
      this.wechat.delete(child)
      this.adapters.delete(child)
      child.off('exit', remove)
      child.off('error', remove)
    }
    this.releases.add(remove)
    child.once('exit', remove)
    child.once('error', remove)
  }

  attach(child: ChildProcess) {
    this.detach?.()
    const detach = () => {
      child.off('message', receive)
      child.off('exit', detach)
      child.off('error', detach)
      child.off('disconnect', detach)
      if (this.detach === detach) this.detach = undefined
    }
    const receive = async (raw: unknown) => {
      const message = raw as Record<string, unknown> | null
      if (this.detach !== detach || !child.connected || message?.protocol !== REMOTE_IM_PROTOCOL ||
          typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id) ||
          (message.action !== 'restart' && message.action !== 'status' && message.action !== 'wechat-status')) return
      let running: string[] | undefined
      try {
        if (message.action === 'restart') await this.restart()
        running = [...new Set([...this.adapters].filter(([adapter]) => !adapter.killed).map(([, name]) => name))]
      } catch { /* The server reports an unconfirmed request and never resends it. */ }
      if (this.detach === detach && child.connected) {
        const wechat = message.action === 'wechat-status'
          ? [...this.wechat].reverse().find(([adapter]) => !adapter.killed)?.[1] ?? { state: 'offline' }
          : undefined
        try { child.send({ protocol: REMOTE_IM_PROTOCOL, id: message.id, running, wechat }, () => {}) } catch { detach() }
      }
    }
    this.detach = detach
    child.on('message', receive)
    child.once('error', detach)
    child.once('disconnect', detach)
    child.once('exit', detach)
  }

  dispose() {
    this.detach?.()
    for (const release of this.releases) release()
    this.wechat.clear()
    this.adapters.clear()
  }
}
