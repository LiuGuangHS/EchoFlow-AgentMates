import { Worker } from 'node:worker_threads'
import { getConfiguredAdapterPlatforms, type AdapterPlatform } from '../../../adapters/common/config.js'
import { parseWechatStatus, type WechatChannelStatus } from './remoteHostProtocol.js'

type Channel = {
  worker: Worker
  status: WechatChannelStatus
  exited: Promise<void>
  stopping?: Promise<void>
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
    const channel: Channel = {
      worker, status: { state: 'connecting' },
      exited: new Promise(resolve => worker.once('exit', () => {
        if (this.channels.get(platform)?.worker === worker) {
          this.channels.delete(platform)
          if (!channel.stopping) this.failures.add(platform)
        }
        resolve()
      })),
    }
    this.channels.set(platform, channel)
    worker.on('message', message => {
      const status = parseWechatStatus(message)
      if (status && !channel.stopping) channel.status = status
    })
    worker.on('error', () => { channel.status = { state: 'offline' } })
  }

  private stop(channel: Channel) {
    if (!channel.stopping) {
      channel.status = { state: 'offline' }
      channel.stopping = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          void channel.worker.terminate().catch(reject)
        }, this.graceMs)
        const deadline = setTimeout(() => reject(new Error('Adapter stop unconfirmed')), this.graceMs + 2000)
        void channel.exited.then(() => {
          clearTimeout(timeout)
          clearTimeout(deadline)
          resolve()
        })
        try { channel.worker.postMessage('stop') } catch { void channel.worker.terminate().catch(reject) }
      })
    }
    return channel.stopping
  }

  async close() {
    this.closed = true
    await Promise.allSettled([...this.channels.values()].map(channel => this.stop(channel)))
  }

  async request(action: 'start' | 'status' | 'stop' | 'restart', signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.closed) throw new Error('IM closed')
    if (action !== 'status') {
      if (this.busy) throw new Error('IM operation in progress')
      this.busy = true
      try {
        const selected = action === 'stop' ? [] : this.configured()
        if (action !== 'start') {
          await Promise.all([...this.channels.values()].map(channel => this.stop(channel)))
          this.failures.clear()
        }
        signal.throwIfAborted()
        if (this.closed) throw new Error('IM closed')
        for (const platform of selected) {
          if (this.channels.has(platform)) continue
          this.failures.delete(platform)
          try { this.start(platform) } catch { this.failures.add(platform) }
        }
        if (this.failures.size) throw new Error('IM start incomplete')
      } finally {
        this.busy = false
      }
    }
    const states: Record<string, WechatChannelStatus['state']> = {}
    for (const platform of this.failures) states[platform] = 'offline'
    for (const [platform, channel] of this.channels) states[platform] = channel.status.state
    return { running: Object.keys(states).filter(platform => states[platform] === 'online'), states, busy: this.busy }
  }
}
