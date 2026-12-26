import { Worker } from 'node:worker_threads'
import { getConfiguredAdapterPlatforms, type AdapterPlatform } from '../../../adapters/common/config.js'
import { isImPlatform, isImPlatformList, parseWechatStatus, type WechatChannelStatus } from './remoteHostProtocol.js'

type Channel = {
  worker: Worker
  status: WechatChannelStatus
  stopping?: boolean
  stopAttempt?: Promise<void>
}

function spawn(platform: AdapterPlatform, serverUrl: string) {
  return new Worker(new URL('../../../adapters/common/standalone-worker.ts', import.meta.url), {
    workerData: { platform, serverUrl },
  })
}

export class StandaloneIm {
  private channels = new Map<AdapterPlatform, Channel>()
  private failures = new Set<AdapterPlatform>()
  private busy = false
  private closed = false

  constructor(
    private serverUrl: string,
    private configured = getConfiguredAdapterPlatforms,
    private launch = spawn,
    private graceMs = 3000,
  ) {}

  private start(platform: AdapterPlatform) {
    const worker = this.launch(platform, this.serverUrl)
    const channel: Channel = { worker, status: { state: 'connecting' } }
    worker.once('exit', () => {
      if (this.channels.get(platform) !== channel) return
      this.channels.delete(platform)
      if (!channel.stopping) this.failures.add(platform)
    })
    this.channels.set(platform, channel)
    worker.on('message', message => {
      const status = parseWechatStatus(message)
      if (status && !channel.stopping) channel.status = status
    })
    worker.on('error', () => { channel.status = { state: 'offline' } })
  }

  private stop(channel: Channel) {
    if (channel.stopAttempt) return channel.stopAttempt
    channel.stopping = true
    channel.status = { state: 'offline' }
    const { worker } = channel
    let timeout: ReturnType<typeof setTimeout> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let exited: () => void
    channel.stopAttempt = new Promise<void>((resolve, reject) => {
      exited = resolve
      worker.once('exit', exited)
      const terminate = () => { void worker.terminate().catch(reject) }
      deadline = setTimeout(() => reject(new Error('Adapter stop unconfirmed')), this.graceMs + 2000)
      try {
        worker.postMessage('stop')
        timeout = setTimeout(terminate, this.graceMs)
      } catch { terminate() }
    }).finally(() => {
      clearTimeout(timeout)
      clearTimeout(deadline)
      worker.off('exit', exited)
      channel.stopAttempt = undefined
    })
    return channel.stopAttempt
  }

  async close() {
    this.closed = true
    await Promise.allSettled([...this.channels.values()].map(channel => this.stop(channel)))
  }

  private validateSelection(platforms: unknown) {
    if (!isImPlatformList(platforms) || !platforms.length) throw new Error('Invalid IM selection')
    const configured = this.configured()
    if (!platforms.every(platform => configured.includes(platform))) throw new Error('IM platform unavailable')
    return [...platforms]
  }

  private async drainForReconnect(platform: unknown) {
    if (!isImPlatform(platform)) throw new Error('Invalid IM platform')
    const selected = this.validateSelection([platform])
    const channel = this.channels.get(platform)
    if (channel) await this.stop(channel)
    return selected
  }

  async request(action: 'start' | 'status' | 'stop' | 'restart' | 'select' | 'reconnect', signal: AbortSignal, target?: unknown) {
    signal.throwIfAborted()
    if (this.closed) throw new Error('IM closed')
    if (action !== 'status') {
      if (this.busy) throw new Error('IM operation in progress')
      if (action === 'start' && [...this.channels.values()].some(channel => channel.stopping)) {
        throw new Error('Adapter stop unconfirmed')
      }
      this.busy = true
      try {
        let selected: AdapterPlatform[]
        if (action === 'reconnect') {
          selected = await this.drainForReconnect(target)
        } else {
          selected = action === 'select' ? this.validateSelection(target) : action === 'stop' ? [] : this.configured()
          if (action !== 'start') {
            await Promise.all([...this.channels.values()].map(channel => this.stop(channel)))
            this.failures.clear()
          }
        }
        signal.throwIfAborted()
        if (this.closed) throw new Error('IM closed')
        if (action === 'select' || action === 'reconnect') this.validateSelection(selected)
        for (const platform of selected) {
          if (this.channels.has(platform)) continue
          this.failures.delete(platform)
          try { this.start(platform) } catch { this.failures.add(platform) }
        }
        const failed = action === 'reconnect' ? selected.some(platform => this.failures.has(platform)) : this.failures.size > 0
        if (failed) throw new Error('IM start incomplete')
      } finally {
        this.busy = false
      }
    }
    const states: Record<string, WechatChannelStatus['state']> = {}
    for (const platform of this.failures) states[platform] = 'offline'
    for (const [platform, channel] of this.channels) states[platform] = channel.status.state
    return {
      running: Object.keys(states).filter(platform => states[platform] === 'online'), states, busy: this.busy,
      ...(action === 'status' && { configured: this.configured() }),
    }
  }
}
