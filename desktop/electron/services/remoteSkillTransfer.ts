import { randomUUID } from 'node:crypto'
import type { RemoteSkillChoice, RemoteSkillAction } from '../../src/lib/desktopHost/remoteHosts'
import { RemoteHostFault } from './remoteHostConnection'

type Request = (path: string, body: unknown, signal: AbortSignal) => Promise<Record<string, unknown>>
type Package = { name: string; kind: 'skill'; data: { version: string; index: number; count: number; action: 'upload' } }
type Candidate = {
  choice: RemoteSkillChoice
  version?: string
  previous?: string
  replacing?: boolean
  receipt?: { current: string; previous: string }
}

function version(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function validate(items: unknown, name: string): asserts items is Package[] {
  if (!Array.isArray(items) || !items.length || items.length > 8 ||
      !items.every((item, index) => item?.kind === 'skill' && item.name === name &&
        item.data?.action === 'upload' && item.data.confirmed === true && item.data.replace === undefined && item.data.index === index &&
        item.data.count === items.length && version(item.data.version) && item.data.version === items[0].data.version)) {
    throw new RemoteHostFault('failed')
  }
}

export class RemoteSkillTransfer {
  private readonly candidates = new Map<string, Candidate>()
  private active?: { id: string; controller: AbortController; cleanup?: Promise<unknown> }

  constructor(
    private readonly local: (name: string, signal: AbortSignal) => Promise<Record<string, unknown>>,
    private readonly remote: Request,
    private readonly lifetime: AbortSignal,
  ) {}

  get busy() { return Boolean(this.active) }

  list(names: string[]) {
    if (this.busy) throw new RemoteHostFault('failed')
    const receipts = new Map(Array.from(this.candidates.values(), candidate => [candidate.choice.name, candidate.receipt]))
    this.candidates.clear()
    return names.map(name => {
      const id = randomUUID()
      const receipt = receipts.get(name)
      const candidate: Candidate = { receipt, choice: { id, name, status: 'ready' } }
      if (receipt) candidate.choice.rollback = true
      this.candidates.set(id, candidate)
      return candidate.choice
    })
  }

  async run(id: string, action: RemoteSkillAction) {
    const candidate = this.candidates.get(id)
    if (!candidate) throw new RemoteHostFault('failed')
    const { choice } = candidate
    if (action === 'cancel') {
      const active = this.active
      if (!choice.rollback && (active?.id === id || choice.status === 'failed')) {
        choice.status = 'failed'
        candidate.replacing = false
        candidate.previous = undefined
        delete choice.remoteVersion
        delete choice.localVersion
      }
      if (!active || active.id !== id || active.controller.signal.aborted) return choice
      active.controller.abort()
      if (candidate.version && !choice.rollback) {
        active.cleanup = this.remote('/sync/apply', {
          kind: 'skill', name: choice.name, data: { action: 'cancel', version: candidate.version },
        }, this.lifetime).catch(() => undefined)
      }
      return choice
    }
    if (this.busy || (action === 'replace' && choice.status !== 'conflict') ||
        (action === 'rollback' && !candidate.receipt) ||
        (action === 'upload' && choice.status !== 'ready' && (choice.status !== 'failed' || candidate.receipt))) {
      throw new RemoteHostFault('failed')
    }
    const controller = new AbortController()
    this.active = { id, controller }
    const signal = AbortSignal.any([this.lifetime, controller.signal])
    try {
      if (action === 'rollback') {
        await this.rollback(candidate, signal)
      } else {
        candidate.receipt = undefined
        choice.rollback = false
        if (action === 'replace') candidate.replacing = true
        await this.upload(candidate, signal)
      }
    } catch (error) {
      this.lifetime.throwIfAborted()
      if (error instanceof RemoteHostFault && error.code === 'expired') throw error
      choice.status = 'failed'
    } finally {
      await this.active.cleanup
      this.active = undefined
    }
    return choice
  }

  private async upload(candidate: Candidate, signal: AbortSignal) {
    const { choice } = candidate
    const { items } = await this.local(choice.name, signal)
    signal.throwIfAborted()
    validate(items, choice.name)
    const incoming = items[0]!.data.version
    if (candidate.version && incoming !== candidate.version) {
      choice.status = 'changed'
      return
    }
    candidate.version = incoming
    const replace = candidate.replacing ? candidate.previous : undefined
    const entry = (index: number) => {
      const item = items[index]!
      return replace ? { ...item, data: { ...item.data, replace } } : item
    }
    let result = await this.remote('/sync/preview', entry(0), signal)
    signal.throwIfAborted()
    let index = -1
    while (result.status === 'ready') {
      const next = result.next
      if (typeof next !== 'number' || !Number.isInteger(next) || next <= index || next >= items.length) {
        throw new RemoteHostFault('failed')
      }
      index = next
      result = await this.remote('/sync/apply', entry(index), signal)
      signal.throwIfAborted()
    }
    if (result.status === 'conflict' && version(result.version)) {
      candidate.previous = result.version
      candidate.replacing = false
      choice.status = 'conflict'
      choice.remoteVersion = result.version.slice(0, 12)
      choice.localVersion = incoming.slice(0, 12)
    } else if (result.status === 'added' && result.version === incoming) {
      const previous = version(result.previous) && result.previous !== incoming &&
        (!replace || result.previous === replace) ? result.previous : undefined
      choice.status = 'added'
      choice.rollback = Boolean(previous)
      candidate.receipt = previous ? { current: incoming, previous } : undefined
      candidate.previous = undefined
      candidate.replacing = false
    } else {
      choice.status = result.status === 'unsupported' ? 'unsupported' : 'failed'
    }
  }

  private async rollback(candidate: Candidate, signal: AbortSignal) {
    const { choice } = candidate
    const { current, previous } = candidate.receipt!
    const item = {
      kind: 'skill', name: choice.name,
      data: { action: 'rollback', confirmed: true, version: previous, replace: current },
    }
    let result = await this.remote('/sync/preview', item, signal)
    signal.throwIfAborted()
    if (result.status === 'ready') result = await this.remote('/sync/apply', item, signal)
    signal.throwIfAborted()
    if (result.status === 'conflict') choice.status = 'changed'
    else if (result.status === 'added' && result.version === previous) choice.status = 'restored'
    else throw new RemoteHostFault('failed')
    candidate.receipt = undefined
    choice.rollback = false
  }
}
